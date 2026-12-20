import json
import runpy
import subprocess
import unittest
from types import SimpleNamespace
from unittest.mock import patch

host = runpy.run_path('native_host.py')['main'].__globals__


def reply(text, code=0):
    return SimpleNamespace(returncode=code, stdout=text)


class NativeChecks(unittest.TestCase):
    def test_telegram_first_and_fallback_order(self):
        for index in range(3):
            with patch.dict(host, read_config_socks_port=lambda: 12001), patch.object(
                    subprocess, 'run', side_effect=[reply('000', 7)] * index + [reply('200')]) as run:
                self.assertTrue(host['check_active_vpn']()['success'])
                urls = ['https://telegram.org/', 'https://www.google.com/generate_204', 'https://openai.com/']
                self.assertEqual([call.args[0][-1] for call in run.call_args_list], urls[:index + 1])
                for call in run.call_args_list:
                    args = call.args[0]
                    self.assertEqual(args[args.index('--socks5-hostname') + 1], '127.0.0.1:12001')
                    self.assertEqual(args[args.index('--noproxy') + 1], '')

    def test_no_candidate_without_telegram(self):
        with patch.object(subprocess, 'run', return_value=reply('503')) as run:
            self.assertFalse(host['check_candidate_port'](12001)['success'])
            self.assertEqual(run.call_count, 1)
            self.assertEqual(run.call_args.args[0][-1], 'https://telegram.org/')

    def test_country_must_be_confirmed(self):
        for value in ('loc=RU', 'loc=XX', 'loc=ZZ', 'loc=EU', 'loc=', 'loc=ru', 'error'):
            with patch.object(subprocess, 'run', side_effect=[reply('200'), reply(value)]):
                self.assertFalse(host['check_candidate_port'](12001)['success'])
        with patch.object(subprocess, 'run', side_effect=[reply('200'), reply('colo=ABC\nloc=FI\n')]):
            self.assertEqual(host['check_candidate_port'](12001), {'success': True, 'country': 'FI'})

    def test_daily_availability_uses_telegram_without_inbounds(self):
        class Captured(Exception):
            pass

        def inspect(*args, **kwargs):
            config = json.load(kwargs['stdin'])
            self.assertNotIn('inbounds', config)
            self.assertEqual(config['observatory']['probeUrl'], 'https://telegram.org/')
            raise Captured()

        with patch.object(subprocess, 'Popen', side_effect=inspect), self.assertRaises(Captured):
            host['check_availability']('{"outbounds":[{"protocol":"vless"}]}', False)


if __name__ == '__main__':
    unittest.main()
