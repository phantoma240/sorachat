try {
  const standalone=matchMedia('(display-mode: standalone)').matches || navigator.standalone===true;
  document.documentElement.classList.toggle('sora-standalone',standalone);
  const saved=localStorage.getItem('sora-language');
  const locale=['fa','ar','en'].includes(saved)?saved:(navigator.languages||[navigator.language]).map(s=>s.toLowerCase().split(/[-_]/)[0]).find(s=>['fa','ar','en'].includes(s))||'en';
  document.documentElement.lang=locale;document.documentElement.dir=locale==='en'?'ltr':'rtl';
  const theme=localStorage.getItem('sora-theme');
  document.documentElement.dataset.theme=['dark','light'].includes(theme)?theme:matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';
} catch {}
