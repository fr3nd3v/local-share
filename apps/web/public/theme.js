const preference = localStorage.getItem('ls-theme') || 'system';
const mode =
  preference === 'system'
    ? matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light'
    : preference;
document.documentElement.dataset.theme = mode;
document.documentElement.lang = localStorage.getItem('ls-language') || 'ru';
