#!/usr/bin/env python3
import sys
import json
import subprocess
import os
import struct
import base64
import re
import selectors
import tempfile
import urllib.request
import uuid
from urllib.parse import urlparse, parse_qs, unquote

import signal
import time
import socket

LOG_FILE = '/tmp/native_host.log'
CONFIG_DIR = os.path.expanduser('~/.config/vlinx')
CONFIG_FILE = os.path.join(CONFIG_DIR, 'xray_config.json')
ENABLED_FLAG = os.path.join(CONFIG_DIR, 'enabled')
HWID_FILE = os.path.join(CONFIG_DIR, 'hwid')

# Xray живёт в user-сервисе systemd и стартует при входе в систему, если ENABLED_FLAG есть
SERVICE = 'vlinx-xray.service'

# Старый способ запуска (xray прямо из native host), гасим при подключении/отключении
LEGACY_CONFIG_FILE = '/tmp/xray_config.json'
LEGACY_XRAY_MATCH = 'xray run -c ' + LEGACY_CONFIG_FILE

# Локальные порты по умолчанию
SOCKS_PORT = 1080
HTTP_PORT = 10809

SUB_USER_AGENT = 'v2rayN/6.42'
SUB_TIMEOUT = 15

def get_or_create_hwid():
    try:
        os.makedirs(os.path.dirname(HWID_FILE), exist_ok=True)
        if os.path.exists(HWID_FILE):
            with open(HWID_FILE) as f:
                hwid = f.read().strip()
                if len(hwid) == 32:
                    return hwid
        import hashlib, uuid as _uuid
        hwid = hashlib.md5(_uuid.uuid4().bytes).hexdigest()
        with open(HWID_FILE, 'w') as f:
            f.write(hwid)
        log(f'Generated new HWID: {hwid}')
        return hwid
    except Exception as e:
        log(f'get_or_create_hwid error: {e}')
        import hashlib, uuid as _uuid
        return hashlib.md5(_uuid.uuid4().bytes).hexdigest()

def log(message):
    try:
        os.makedirs(os.path.dirname(LOG_FILE), exist_ok=True)
        with open(LOG_FILE, 'a', encoding='utf-8') as f:
            f.write(message + '\n')
    except Exception:
        pass

def read_message():
    raw_length = sys.stdin.buffer.read(4)
    if not raw_length:
        log('No input received')
        return None
    message_length = struct.unpack('@I', raw_length)[0]
    message = sys.stdin.buffer.read(message_length)
    try:
        return message.decode('utf-8')
    except UnicodeDecodeError:
        log('Error: Failed to decode input as UTF-8, trying latin1')
        return message.decode('latin1')

def send_message(message):
    encoded_message = json.dumps(message, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    if len(encoded_message) > 1024 * 1024:
        import gzip
        packed = base64.b64encode(gzip.compress(encoded_message)).decode('ascii')
        encoded_message = json.dumps({'encoding': 'gzip-base64', 'data': packed}, separators=(',', ':')).encode('utf-8')
        if len(encoded_message) > 1024 * 1024:
            encoded_message = json.dumps({'success': False, 'error': 'Subscription is too large for native messaging'}).encode('utf-8')
    length = len(encoded_message)
    sys.stdout.buffer.write(struct.pack('@I', length))
    sys.stdout.buffer.write(encoded_message)
    sys.stdout.buffer.flush()

def fetch_subscription(sub_url, device_id=None):
    import socket, platform as _platform
    hwid = device_id or get_or_create_hwid()
    hostname = socket.gethostname()
    machine = _platform.machine()
    headers = {
        'User-Agent':        'Happ/2.14.0/Linux/2605071234511',
        'X-App-Version':     '2.14.0',
        'X-Device-Locale':   'RU',
        'X-Device-Os':       'Linux',
        'X-Device-Model':    f'{hostname}_{machine}',
        'X-Hwid':            hwid,
        'X-Ver-Os':          'linux_unknown',
        'Accept-Language':   'ru-RU,en,*',
    }
    log(f'Fetching subscription: {sub_url} hwid={hwid}')
    req = urllib.request.Request(sub_url, headers=headers)
    with urllib.request.urlopen(req, timeout=SUB_TIMEOUT) as resp:
        raw = resp.read()
        resp_headers = {k.lower(): v for k, v in resp.headers.items()}
    return raw, resp_headers

def decode_subscription_body(raw_bytes):
    text = raw_bytes.decode('utf-8', errors='replace').strip()
    # JSON или plain text с vless:// — возвращаем как есть
    if text.startswith('[') or text.startswith('{'):
        return text
    if 'vless://' in text or 'vmess://' in text or 'trojan://' in text or 'ss://' in text:
        return text
    # Иначе пробуем base64 (с паддингом и без)
    try:
        padded = text + '=' * (-len(text) % 4)
        decoded = base64.b64decode(padded, validate=False).decode('utf-8', errors='replace')
        return decoded
    except Exception as e:
        log(f'base64 decode failed: {e}')
        return text

def parse_sub_userinfo(value):
    # Формат: upload=...; download=...; total=...; expire=...
    info = {}
    if not value:
        return info
    for part in value.split(';'):
        part = part.strip()
        if '=' in part:
            k, v = part.split('=', 1)
            try:
                info[k.strip()] = int(v.strip())
            except ValueError:
                info[k.strip()] = v.strip()
    return info

def parse_servers_from_text(text):
    text = text.strip()

    # JSON-массив Xray-конфигов (формат happ/RemnaWave)
    if text.startswith('[') or text.startswith('{'):
        try:
            data = json.loads(text)
            if isinstance(data, dict):
                data = [data]
            servers = []
            for item in data:
                if not isinstance(item, dict):
                    continue
                name = item.get('remarks', '') or item.get('id', 'Server')
                # host берём из первого outbound для пинга
                host = ''
                try:
                    host = item['outbounds'][0]['settings']['vnext'][0]['address']
                except Exception:
                    pass
                servers.append({'key': json.dumps(item, ensure_ascii=False), 'name': name, 'host': host})
            log(f'Parsed {len(servers)} servers from JSON array')
            return servers
        except Exception as e:
            log(f'JSON parse failed: {e}, falling back to text parser')

    # Обычный текст с vless:// строками
    servers = []
    for line in text.splitlines():
        line = line.strip()
        if not line or not line.startswith('vless://'):
            continue
        parsed = urlparse(line)
        host = parsed.hostname or ''
        if host in ('0.0.0.0', '127.0.0.1', ''):
            log(f'Skipping placeholder server: {line[:80]}')
            continue
        name = ''
        if '#' in line:
            name = unquote(line.split('#', 1)[1])
        if not name:
            name = host
        servers.append({'key': line, 'name': name, 'host': host})
    return servers

def parse_vless_url(vless_url):
    parsed = urlparse(vless_url)
    if parsed.scheme != 'vless':
        raise ValueError("Invalid VLESS URL")

    query = parse_qs(parsed.query)
    config = {
        'id': parsed.username,
        'server': parsed.hostname,
        'port': int(parsed.port or 443),
        'type': query.get('type', ['tcp'])[0],
        'security': query.get('security', ['none'])[0],
        'sni': query.get('sni', [None])[0],
        'pbk': query.get('pbk', [None])[0],
        'fp': query.get('fp', [''])[0],
        'sid': query.get('sid', [''])[0],
        'spx': unquote(query.get('spx', [''])[0]),
        'flow': query.get('flow', [None])[0],
        'path': unquote(query.get('path', ['/'])[0]),
        'mode': query.get('mode', [None])[0],
        'concurrency': query.get('concurrency', [None])[0],
        'serviceName': query.get('serviceName', [''])[0],
    }
    return config

def find_local_socks_port(xray_config):
    try:
        for inbound in xray_config.get('inbounds', []):
            if inbound.get('protocol') == 'socks':
                return int(inbound.get('port', 1080))
    except Exception as e:
        log(f'find_local_socks_port error: {e}')
    return 1080

def find_local_http_port(xray_config):
    try:
        for inbound in xray_config.get('inbounds', []):
            if inbound.get('protocol') == 'http':
                return int(inbound.get('port', HTTP_PORT))
    except Exception as e:
        log(f'find_local_http_port error: {e}')
    return None

def ensure_http_inbound(xray_config, port=HTTP_PORT):
    """Гарантирует HTTP-прокси для внешних приложений (не только браузера)."""
    existing = find_local_http_port(xray_config)
    if existing:
        log(f'HTTP inbound already present on port {existing}')
        return existing
    xray_config.setdefault('inbounds', []).append({
        "port": port,
        "protocol": "http",
        "listen": "127.0.0.1",
        "settings": {},
        "tag": "http-in"
    })
    log(f'HTTP inbound added on 127.0.0.1:{port}')
    return port

def read_config_ports():
    """(socks_port, http_port) из реально записанного на диск конфига."""
    for path in (CONFIG_FILE, LEGACY_CONFIG_FILE):
        try:
            with open(path, encoding='utf-8') as f:
                cfg = json.load(f)
            return find_local_socks_port(cfg), find_local_http_port(cfg)
        except Exception:
            continue
    return None, None

def read_config_socks_port():
    """Порт SOCKS из реально записанного на диск конфига (или None)."""
    return read_config_ports()[0]

def systemctl(*args):
    env = dict(os.environ)
    env.setdefault('XDG_RUNTIME_DIR', f'/run/user/{os.getuid()}')
    return subprocess.run(['systemctl', '--user', *args], capture_output=True, text=True, env=env)

def get_service_pids():
    if systemctl('is-active', '--quiet', SERVICE).returncode != 0:
        return []
    out = systemctl('show', '-p', 'MainPID', '--value', SERVICE).stdout.strip()
    return [int(out)] if out.isdigit() and int(out) > 0 else []

def service_journal_tail(lines=5):
    result = subprocess.run(
        ['journalctl', '--user', '-u', SERVICE, '-n', str(lines), '--no-pager', '-o', 'cat'],
        capture_output=True, text=True
    )
    return result.stdout.strip()

def get_legacy_pids():
    result = subprocess.run(['pgrep', '-f', LEGACY_XRAY_MATCH], capture_output=True, text=True)
    if result.returncode != 0:
        return []
    return [int(p) for p in result.stdout.split() if p.isdigit()]

def get_xray_pids():
    return get_service_pids() + get_legacy_pids()

def stop_xray(timeout=5.0):
    """Останавливаем сервис, затем добиваем старый xray из /tmp, если он ещё жив."""
    if get_service_pids():
        log(f'Stopping {SERVICE}')
        result = systemctl('stop', SERVICE)
        if result.returncode != 0:
            log(f'systemctl stop failed: {result.stderr.strip()}')
    if get_service_pids():
        log(f'{SERVICE} still running after stop')
        return False
    return stop_legacy_xray(timeout)

def stop_legacy_xray(timeout=5.0):
    """SIGTERM -> ждём реальной смерти -> SIGKILL. Без гонок с 0.3 сек."""
    pids = get_legacy_pids()
    if not pids:
        return True
    log(f'Stopping legacy xray, pids={pids}')
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not get_legacy_pids():
            log('Xray stopped (SIGTERM)')
            return True
        time.sleep(0.1)
    left = get_legacy_pids()
    log(f'Xray still alive after SIGTERM: {left}, sending SIGKILL')
    for pid in left:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    time.sleep(0.3)
    remaining = get_legacy_pids()
    if remaining:
        log(f'Xray NOT killed, remaining pids={remaining}')
        return False
    return True

def wait_port_free(port, timeout=5.0):
    """Порт свободен, если мы можем сами на него забиндиться."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        s = socket.socket()
        try:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind(('127.0.0.1', port))
            return True
        except OSError:
            time.sleep(0.1)
        finally:
            s.close()
    return False

def wait_port_listening(port, timeout=8.0):
    """Ждём, пока новый Xray реально начнёт слушать свой SOCKS-порт."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if systemctl('is-failed', '--quiet', SERVICE).returncode == 0:
            return False
        try:
            with socket.create_connection(('127.0.0.1', port), timeout=0.5):
                return True
        except OSError:
            time.sleep(0.1)
    return False

def build_config_from_vless(vless_url):
    config = parse_vless_url(vless_url)
    net = config["type"]

    # Пользователь: flow только если явно задан
    user = {
        "id": config["id"],
        "encryption": "none",
    }
    if config["flow"]:
        user["flow"] = config["flow"]

    # streamSettings
    stream = {
        "network": net,
        "security": config["security"],
    }

    if config["security"] == "reality":
        stream["realitySettings"] = {
            "serverName": config["sni"],
            "fingerprint": config["fp"],
            "publicKey": config["pbk"],
            "shortId": config["sid"],
            "spiderX": config["spx"] or "",
        }
    elif config["security"] == "tls":
        stream["tlsSettings"] = {
            "serverName": config["sni"],
            "fingerprint": config["fp"],
        }

    if net == "ws":
        stream["wsSettings"] = {
            "path": config.get("path", "/"),
            "headers": {"Host": config["sni"] or ""},
        }
    elif net == "xhttp":
        xhttp_settings = {"path": config.get("path", "/")}
        if config.get("mode"):
            xhttp_settings["mode"] = config["mode"]
        if config.get("concurrency"):
            try:
                xhttp_settings["concurrency"] = int(config["concurrency"])
            except (ValueError, TypeError):
                pass
        stream["xhttpSettings"] = xhttp_settings
    elif net == "grpc":
        stream["grpcSettings"] = {
            "serviceName": config.get("serviceName", ""),
        }
    elif net == "h2":
        stream["httpSettings"] = {
            "path": config.get("path", "/"),
            "host": [config["sni"]] if config["sni"] else [],
        }

    xray_config = {
        "inbounds": [
            {
                "port": SOCKS_PORT,
                "protocol": "socks",
                "listen": "127.0.0.1",
                "settings": {
                    "auth": "noauth",
                    "udp": True
                },
                "tag": "socks-in"
            }
        ],
        "outbounds": [
            {
                "protocol": "vless",
                "settings": {
                    "vnext": [
                        {
                            "address": config["server"],
                            "port": config["port"],
                            "users": [user]
                        }
                    ]
                },
                "streamSettings": stream,
                "tag": "proxy"
            }
        ]
    }
    return xray_config, SOCKS_PORT

def build_config_from_json(raw_json):
    xray_config = json.loads(raw_json)
    socks_port = find_local_socks_port(xray_config)
    return xray_config, socks_port

TELEGRAM_URL = 'https://telegram.org/'

def probe_https(port, url, head=False, limit=5):
    mode = ['--head', '--output', os.devnull, '--write-out', '%{http_code}'] if head else ['--fail', '--max-filesize', '4096']
    return subprocess.run(
        ['curl', '-q', '--silent', *mode, '--noproxy', '', '--socks5-hostname', f'127.0.0.1:{port}',
         '--connect-timeout', str(limit - 2), '--max-time', str(limit), url],
        stdin=subprocess.DEVNULL, capture_output=True, timeout=limit + 1, text=True)

def check_candidate_port(port):
    telegram = probe_https(port, TELEGRAM_URL, head=True, limit=8)
    if telegram.returncode or not re.fullmatch(r'[23]\d\d', telegram.stdout):
        return {'success': False}
    trace = probe_https(port, 'https://www.cloudflare.com/cdn-cgi/trace', limit=8)
    match = re.search(r'(?m)^loc=([A-Z]{2})$', trace.stdout)
    if trace.returncode or not match or match[1] in ('RU', 'XX', 'ZZ', 'EU'):
        return {'success': False}
    return {'success': True, 'country': match[1]}

def verify_candidate(config):
    tag = next((item.get('tag') for item in config.get('inbounds', [])
                if item.get('protocol') == 'socks'), None)
    probe = {key: config[key] for key in ('outbounds', 'dns', 'routing', 'policy')
             if key in config}
    probe['log'] = {'loglevel': 'none', 'access': 'none'}
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    probe['inbounds'] = [{'listen': '127.0.0.1', 'port': port, 'protocol': 'socks',
                          'tag': tag or 'socks-in', 'settings': {'auth': 'noauth', 'udp': False}}]
    with tempfile.TemporaryFile() as input_file:
        input_file.write(json.dumps(probe).encode())
        input_file.seek(0)
        with subprocess.Popen(['/usr/local/bin/xray', 'run', '-c', 'stdin:'],
                              stdin=input_file, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL) as process:
            try:
                deadline = time.monotonic() + 2
                while process.poll() is None and time.monotonic() < deadline:
                    try:
                        with socket.create_connection(('127.0.0.1', port), timeout=0.2):
                            break
                    except OSError:
                        time.sleep(0.03)
                else:
                    return {'success': False}
                result = check_candidate_port(port)
                return result if process.poll() is None else {'success': False}
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=1)

def check_active_vpn():
    port = read_config_socks_port()
    if not port or not (1 <= port <= 65535):
        return {'success': False, 'unreachable': True, 'error': 'Нет порта SOCKS'}
    for url in (TELEGRAM_URL, 'https://www.google.com/generate_204', 'https://openai.com/'):
        try:
            result = probe_https(port, url, head=True)
        except OSError:
            return {'success': False, 'error': 'Не удалось запустить curl'}
        except subprocess.TimeoutExpired:
            continue
        if result.returncode == 0 and result.stdout.isdigit() and 200 <= int(result.stdout) < 400:
            return {'success': True, 'port': port}
    return {'success': False, 'unreachable': True}

def check_availability(raw_value, obfuscation, verify=False):
    try:
        raw_value = raw_value.strip()
        if raw_value.startswith('{'):
            config, _ = build_config_from_json(raw_value)
        else:
            config, _ = build_config_from_vless(raw_value)
        if obfuscation:
            config = apply_obfuscation(config)
        outbounds = config['outbounds']
        outbound = next(o for o in outbounds if o['protocol'] not in
                        {'freedom', 'blackhole', 'dns', 'loopback'})
    except (AttributeError, KeyError, StopIteration, TypeError, ValueError):
        return {'success': False, 'error': 'Некорректный конфиг'}

    if verify:
        return verify_candidate(config)

    tag = outbound.get('tag')
    if not tag:
        tag = 'vlinx-probe-' + uuid.uuid4().hex
        outbound['tag'] = tag
    test_config = {key: config[key] for key in ('outbounds', 'dns', 'routing', 'policy')
                   if key in config}
    test_config['log'] = {'loglevel': 'info', 'access': 'none'}
    test_config['observatory'] = {
        'subjectSelector': [tag],
        'probeUrl': TELEGRAM_URL,
        'probeInterval': '1h',
        'enableConcurrency': True
    }
    result_pattern = re.compile(rb'app/observatory: the outbound ' +
                                re.escape(tag.encode()) +
                                rb' is (?:alive:([0-9.eE+-]+)$|dead:)')
    try:
        with tempfile.TemporaryFile() as input_file, selectors.DefaultSelector() as selector:
            input_file.write(json.dumps(test_config).encode())
            input_file.seek(0)
            with subprocess.Popen(['/usr/local/bin/xray', 'run', '-c', 'stdin:'],
                                  stdin=input_file, stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT) as process:
                try:
                    selector.register(process.stdout, selectors.EVENT_READ)
                    deadline = time.monotonic() + 8
                    pending = b''
                    while remaining := deadline - time.monotonic():
                        if remaining <= 0 or not selector.select(remaining):
                            break
                        chunk = os.read(process.stdout.fileno(), 8192)
                        if not chunk:
                            return {'success': False, 'error': 'Ошибка запуска Xray'}
                        *lines, pending = (pending + chunk).split(b'\n')
                        for line in lines:
                            result = result_pattern.search(line)
                            if result:
                                if result[1] is None:
                                    return {'success': False, 'error': 'Недоступен'}
                                return {'success': True, 'ms': round(float(result[1]) * 1000)}
                finally:
                    if process.poll() is None:
                        process.kill()
                        process.wait(timeout=2)
    except (OSError, subprocess.TimeoutExpired):
        return {'success': False, 'error': 'Ошибка запуска Xray'}
    return {'success': False, 'error': 'Таймаут проверки'}

def apply_obfuscation(xray_config):
    """
    Добавляет фрагментирование TLS Hello и мультиплексирование.
    Мультиплексирование применяется только к аутбаундам БЕЗ xtls-rprx-vision —
    этот flow несовместим с mux в Xray.
    Пресет: fragment tlshello 50-100 / 10-20 ms + mux (TCP×8, XUDP×8, reject QUIC)
    """
    for outbound in xray_config.get('outbounds', []):
        protocol = outbound.get('protocol', '')
        if protocol not in ('vless', 'vmess', 'trojan'):
            continue

        # Проверяем, есть ли xtls-rprx-vision у любого пользователя
        has_xtls_flow = False
        try:
            for peer in outbound['settings'].get('vnext', []):
                for user in peer.get('users', []):
                    if 'xtls' in user.get('flow', ''):
                        has_xtls_flow = True
                        break
        except Exception:
            pass

        # Фрагментирование совместимо с xtls-rprx-vision
        stream = outbound.setdefault('streamSettings', {})
        sockopt = stream.setdefault('sockopt', {})
        sockopt['fragment'] = {
            'packets': 'tlshello',
            'length': '50-100',
            'interval': '10-20',
        }

        # Мультиплексирование несовместимо с xtls-rprx-vision — пропускаем
        if has_xtls_flow:
            log(f'Obfuscation: skipping mux for outbound "{outbound.get("tag","")}" (xtls-rprx-vision)')
            continue

        outbound['mux'] = {
            'enabled': True,
            'concurrency': 8,
            'xudpConcurrency': 8,
            'xudpProxyUDP443': 'reject',
        }

    log('Obfuscation applied (fragment tlshello; mux only where compatible)')
    return xray_config


def download_extension_archive(etag=None):
    import io
    from urllib.error import HTTPError
    deadline = time.monotonic() + 45
    request = urllib.request.Request(
        'https://codeload.github.com/kotiko-oks/VLINX-BE/zip/refs/heads/main',
        headers={'User-Agent': 'VLINX-Updater', 'Cache-Control': 'no-cache'})
    if etag:
        request.add_header('If-None-Match', etag)
    _, http_port = read_config_ports()
    openers = [urllib.request.build_opener(), urllib.request.build_opener(
        urllib.request.ProxyHandler({'https': f'http://127.0.0.1:{http_port}'}))]
    last_error = None
    for opener in openers:
        try:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError('Истекло время скачивания обновления')
            with opener.open(request, timeout=min(12, remaining)) as response:
                output = io.BytesIO()
                while True:
                    if time.monotonic() >= deadline:
                        raise TimeoutError('Истекло время скачивания обновления')
                    block = response.read1(65536)
                    if not block:
                        return output.getvalue(), response.headers.get('ETag')
                    output.write(block)
                    if output.tell() > 20 * 1024 * 1024:
                        raise ValueError('Архив обновления слишком большой')
        except HTTPError as error:
            if error.code == 304 and etag:
                return None, etag
            last_error = error
        except (OSError, ValueError) as error:
            last_error = error
    raise RuntimeError(f'Не удалось скачать обновление: {last_error}')


def write_update_file(path, data, mode):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.vlinx-update-', delete=False) as output:
            temporary = output.name
            output.write(data)
            output.flush()
            os.fchmod(output.fileno(), mode)
        os.replace(temporary, path)
    finally:
        if temporary and os.path.exists(temporary):
            os.unlink(temporary)


def install_extension_archive(archive_bytes, install_dir, state_path, etag=None):
    import ast
    import hashlib
    import io
    import stat
    import zipfile
    from pathlib import Path, PurePosixPath
    install_dir = Path(install_dir).resolve()
    state_path = Path(state_path)
    files = {}
    with zipfile.ZipFile(io.BytesIO(archive_bytes)) as archive:
        entries = archive.infolist()
        if len(entries) > 2000 or sum(item.file_size for item in entries) > 64 * 1024 * 1024:
            raise ValueError('Архив обновления слишком большой')
        roots = set()
        for item in entries:
            parts = item.filename.rstrip('/').split('/')
            if any(part in ('', '.', '..', '.git', '__pycache__') or '\\' in part for part in parts):
                raise ValueError('Некорректный путь в архиве')
            if stat.S_ISLNK(item.external_attr >> 16):
                raise ValueError('Символические ссылки в обновлении не поддерживаются')
            roots.add(parts[0])
            if item.is_dir():
                continue
            if len(parts) < 2 or any(part.startswith('_') and part != '_locales' for part in parts[1:]):
                raise ValueError('Недопустимое имя файла в обновлении')
            relative = str(PurePosixPath(*parts[1:]))
            if relative in files:
                raise ValueError('Повторяющийся файл в архиве')
            files[relative] = archive.read(item)
        if len(roots) != 1:
            raise ValueError('Неверная структура архива')
    manifest = json.loads(files.get('manifest.json', b'{}'))
    version = manifest.get('version', '')
    if manifest.get('name') != 'VLINX' or manifest.get('manifest_version') != 3 or not re.fullmatch(r'\d+(?:\.\d+){0,3}', version):
        raise ValueError('В архиве отсутствует корректный манифест VLINX')
    required = ('native_host.py', 'js/background.js', 'js/ip.js', 'js/domains.js', 'js/popup.js',
                'js/options.js', 'html/domains.html', 'html/popup.html', 'html/options.html', 'css/styles.css')
    if any(not files.get(name) for name in required):
        raise ValueError('В архиве не хватает файлов расширения')
    ast.parse(files['native_host.py'].decode('utf-8'))
    previous = json.loads(state_path.read_text()) if state_path.exists() else {}
    record = {'version': version, 'files': {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}}
    if etag:
        record['etag'] = etag
    managed = previous.get('files', {})
    removed = set(managed) - set(files)
    for name in set(files) | removed:
        relative = PurePosixPath(name)
        if relative.is_absolute() or any(part in ('..', '.', '.git') for part in relative.parts):
            raise ValueError('Некорректный путь обновления')
        target = install_dir / name
        if target.is_symlink() or any(parent.is_symlink() for parent in target.parents if parent != install_dir and install_dir in parent.parents):
            raise ValueError('Нельзя обновлять файлы через символические ссылки')
        if target.exists() and not target.is_file():
            raise ValueError(f'Вместо файла существует каталог: {name}')
        if name in removed and target.exists() and hashlib.sha256(target.read_bytes()).hexdigest() != managed[name]:
            raise ValueError(f'Удалённый из новой версии файл изменён локально: {name}')
    changed = [name for name, data in files.items() if not (install_dir / name).exists() or (install_dir / name).read_bytes() != data]
    removed = [name for name in removed if (install_dir / name).exists()]
    if not changed and not removed:
        if record != previous:
            state_path.parent.mkdir(parents=True, exist_ok=True)
            write_update_file(state_path, json.dumps(record).encode(), 0o600)
        return {'success': True, 'updated': False, 'version': version}
    if (install_dir / '.git').exists():
        result = subprocess.run(['git', '-C', str(install_dir), 'status', '--porcelain'],
                                capture_output=True, text=True, timeout=8, stdin=subprocess.DEVNULL)
        if result.returncode or result.stdout.strip():
            raise ValueError('В папке расширения есть незакоммиченные изменения. Сначала сохраните их.')
    snapshots = {}
    created_dirs = []
    try:
        for name in sorted(set(changed) | set(removed), key=lambda name: (name == 'manifest.json', name)):
            target = install_dir / name
            snapshots[name] = (target.read_bytes(), stat.S_IMODE(target.stat().st_mode)) if target.exists() else None
            if name in removed:
                target.unlink()
                continue
            missing = []
            parent = target.parent
            while not parent.exists():
                missing.append(parent)
                parent = parent.parent
            for directory in reversed(missing):
                directory.mkdir()
                created_dirs.append(directory)
            mode = snapshots[name][1] if snapshots[name] else (0o755 if name == 'native_host.py' else 0o644)
            write_update_file(target, files[name], mode)
        state_path.parent.mkdir(parents=True, exist_ok=True)
        write_update_file(state_path, json.dumps(record).encode(), 0o600)
    except Exception:
        for name, snapshot in reversed(list(snapshots.items())):
            target = install_dir / name
            if snapshot is None:
                target.unlink(missing_ok=True)
            else:
                write_update_file(target, *snapshot)
        for directory in reversed(created_dirs):
            directory.rmdir()
        raise
    return {'success': True, 'updated': True, 'version': version, 'filesChanged': len(changed) + len(removed)}


def update_extension():
    import fcntl
    import hashlib
    from pathlib import Path
    install_dir = Path(__file__).resolve().parent
    identity = hashlib.sha256(str(install_dir).encode()).hexdigest()[:20]
    state_dir = Path(CONFIG_DIR) / 'extension-updates'
    state_dir.mkdir(parents=True, exist_ok=True)
    with (state_dir / f'{identity}.lock').open('w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {'success': False, 'error': 'Обновление уже выполняется'}
        state_path = state_dir / f'{identity}.json'
        state = json.loads(state_path.read_text()) if state_path.exists() else {}
        etag = state.get('etag')
        files = state.get('files', {})
        if etag and files:
            try:
                for name, digest in files.items():
                    path = (install_dir / name).resolve()
                    if install_dir not in path.parents or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
                        etag = None
                        break
            except OSError:
                etag = None
        else:
            etag = None
        archive, etag = download_extension_archive(etag)
        if archive is None:
            return {'success': True, 'updated': False, 'version': state['version']}
        return install_extension_archive(archive, install_dir, state_path, etag)


def main():
    log('Native host started')
    input_data = read_message()
    if not input_data:
        send_message({"success": False, "error": "No input received"})
        return

    try:
        message = json.loads(input_data)
        if message.get('updateExtension') is True:
            send_message(update_extension())
            return
        if message.get('healthCheck') is True:
            send_message(check_active_vpn())
            return
        if message.get('verifyExit') is True:
            port = read_config_socks_port()
            send_message(check_candidate_port(port) if port else {'success': False})
            return
        if 'availability' in message:
            send_message(check_availability(message.get('vlessKey', ''),
                                            message.get('obfuscation', False),
                                            message.get('verifyCandidate') is True))
            return
        log('Request fields: ' + ', '.join(message))

        if 'status' in message:
            pids = get_xray_pids()
            port, http_port = read_config_ports()
            log(f'Status: pids={pids}, config_socks_port={port}, config_http_port={http_port}')
            send_message({"running": bool(pids), "port": port, "httpPort": http_port, "pids": pids})
            return

        if 'ping' in message:
            import socket, time
            host = message.get('host', '')
            port = int(message.get('port', 443))
            try:
                t0 = time.monotonic()
                with socket.create_connection((host, port), timeout=5):
                    pass
                ms = round((time.monotonic() - t0) * 1000)
                send_message({"success": True, "ms": ms})
            except Exception as e:
                send_message({"success": False, "error": str(e)})
            return

        if 'subscription' in message:
            sub_url = message.get('subscription', '').strip()
            device_id = message.get('deviceId', None)
            if not sub_url:
                send_message({"success": False, "error": "Empty subscription URL"})
                return
            try:
                raw, resp_headers = fetch_subscription(sub_url, device_id)
                text = decode_subscription_body(raw)
                servers = parse_servers_from_text(text)
                if not servers:
                    if resp_headers.get('x-hwid-limit') == 'true':
                        send_message({"success": False, "error": "Сервер вернул заглушку: лимит устройств исчерпан. Удалите одно из устройств в личном кабинете подписки."})
                    else:
                        send_message({"success": False, "error": "No VLESS keys found in subscription"})
                    return
                info = {
                    'userinfo': parse_sub_userinfo(resp_headers.get('subscription-userinfo', '')),
                    'updateInterval': resp_headers.get('profile-update-interval'),
                    'title': resp_headers.get('profile-title', ''),
                }
                log(f'Subscription parsed: {len(servers)} servers')
                send_message({
                    "success": True,
                    "servers": servers,
                    "info": info
                })
            except Exception as e:
                log(f'Subscription error: {e}')
                send_message({"success": False, "error": f"Subscription fetch failed: {e}"})
            return

        if 'stop' in message:
            log('Received stop command')
            if os.path.exists(ENABLED_FLAG):
                os.remove(ENABLED_FLAG)
            ok = stop_xray()
            if os.path.exists(LEGACY_CONFIG_FILE):
                os.remove(LEGACY_CONFIG_FILE)
            log(f'Xray stopped: {ok}')
            send_message({"success": True, "status": "Disconnected"})
            return

        raw_value = message.get("vlessKey", "")
        if not raw_value:
            send_message({"success": False, "error": "Empty config"})
            return

        raw_value = raw_value.strip()

        if raw_value.startswith("{"):
            log('Detected JSON config')
            xray_config, socks_port = build_config_from_json(raw_value)
        else:
            log('Detected VLESS URL')
            xray_config, socks_port = build_config_from_vless(raw_value)

        if message.get('obfuscation'):
            xray_config = apply_obfuscation(xray_config)

        http_port = ensure_http_inbound(xray_config)
        log(f'Connect: socks_port={socks_port}, http_port={http_port}')

        os.makedirs(CONFIG_DIR, exist_ok=True)
        new_config_text = json.dumps(xray_config, ensure_ascii=False, indent=2)

        # Сервис уже поднят с тем же конфигом (например, при старте браузера), не дёргаем соединение
        if not message.get('forceRestart') and get_service_pids() and not get_legacy_pids():
            try:
                with open(CONFIG_FILE, encoding='utf-8') as f:
                    same = f.read() == new_config_text
            except Exception:
                same = False
            if same:
                open(ENABLED_FLAG, 'w').close()
                systemctl('enable', SERVICE)
                log('Config unchanged, service already running')
                send_message({"success": True, "status": "Connected", "port": socks_port, "httpPort": http_port})
                return

        if not stop_xray():
            send_message({"success": False, "error": "Не удалось остановить предыдущий процесс Xray"})
            return

        for _p in (socks_port, http_port):
            if not wait_port_free(_p):
                log(f'Port {_p} is still busy after stopping xray')
                send_message({"success": False, "error": f"Порт {_p} занят другим процессом"})
                return

        with open(CONFIG_FILE, 'w', encoding='utf-8') as f:
            f.write(new_config_text)
        os.chmod(CONFIG_FILE, 0o600)
        log(f'Config file written: {CONFIG_FILE}, socks_port={socks_port}')

        open(ENABLED_FLAG, 'w').close()
        systemctl('reset-failed', SERVICE)
        systemctl('enable', SERVICE)
        result = systemctl('start', SERVICE)
        if result.returncode != 0:
            log(f'systemctl start failed: {result.stderr.strip()}')

        if not wait_port_listening(socks_port):
            tail = service_journal_tail()
            log(f'Xray failed to listen on {socks_port}: {tail}')
            stop_xray()
            if os.path.exists(ENABLED_FLAG):
                os.remove(ENABLED_FLAG)
            send_message({"success": False, "error": f"Xray не поднял SOCKS на порту {socks_port} (journalctl --user -u {SERVICE}): {tail[-300:]}"})
            return

        log(f'Xray started via {SERVICE}, pids={get_service_pids()}, socks=127.0.0.1:{socks_port}, http=127.0.0.1:{http_port}')
        send_message({"success": True, "status": "Connected", "port": socks_port, "httpPort": http_port})

    except Exception as e:
        log('Error: ' + str(e))
        send_message({"success": False, "error": str(e)})

if __name__ == "__main__":
    main()
