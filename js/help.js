(() => {
  const panel = document.createElement('dialog');
  panel.className = 'help-sheet';
  panel.id = 'helpSheet';
  panel.setAttribute('aria-labelledby', 'helpTitle');
  panel.setAttribute('aria-describedby', 'helpText');

  const header = document.createElement('header');
  const title = document.createElement('h2');
  title.id = 'helpTitle';
  const close = document.createElement('button');
  close.type = 'button';
  close.setAttribute('aria-label', 'Закрыть подсказку');
  close.textContent = '×';
  const text = document.createElement('p');
  text.id = 'helpText';
  header.append(title, close);
  panel.append(header, text);
  document.body.append(panel);

  for (const button of document.querySelectorAll('button[data-help]')) {
    const hint = document.getElementById(button.dataset.help);
    button.setAttribute('aria-label', 'Справка «' + button.dataset.title + '»');
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-controls', panel.id);
    button.addEventListener('click', () => {
      title.textContent = button.dataset.title;
      text.textContent = hint.textContent;
      panel.showModal();
      panel.scrollTop = 0;
    });
  }

  close.addEventListener('click', () => panel.close());
  panel.addEventListener('click', event => {
    if (event.target !== panel) return;
    const rect = panel.getBoundingClientRect();
    if (event.clientY < rect.top || event.clientX < rect.left || event.clientX > rect.right) {
      panel.close();
    }
  });
})();
