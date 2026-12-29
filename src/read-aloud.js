import { $, $$, toast } from './util.js';

// Keep a single utterance alive, and limit each request to a short passage.
// Some system voices stop without an end event on very long input.
export function passages(text) {
  const parts = [];
  let part = '';
  for (const char of text) {
    part += char;
    if (part.length >= 160 || (part.length > 60 && /[。！？.!?；;\n]/.test(char))) {
      parts.push(part); part = '';
    }
  }
  if (part.trim()) parts.push(part);
  return parts;
}

export function initReadAloud({ current, read }) {
  const button = $('#btn-tts');
  let session;
  function update() {
    for (const b of $$('#btn-tts,[data-command="btn-tts"]')) {
      b.classList.toggle('active', !!session);
      b.setAttribute('aria-pressed', String(!!session));
      b.querySelector('span').textContent = session ? '停止朗读' : '朗读';
      b.title = session ? '停止朗读' : '使用设备本地语音朗读当前页';
    }
  }
  function stop() {
    if (!session) return;
    const previous = session;
    session = null;
    if (previous.utterance) previous.synth.cancel();
    update();
  }
  button.onclick = async () => {
    if (session) return stop();
    const page = current(), synth = window.speechSynthesis;
    if (!page) return toast('请先打开文档。');
    if (!synth || !window.SpeechSynthesisUtterance) return toast('浏览器不支持朗读。','err');
    const token = session = { synth };
    update();
    try {
      const text = (await read(page)).trim();
      if (session !== token) return;
      if (!text) throw new Error('这页没有文字层，请先使用 OCR。');
      if (!synth.getVoices().length) {
        await new Promise(resolve => {
          const timer = setTimeout(done, 1200);
          function done() {
            clearTimeout(timer);
            synth.removeEventListener('voiceschanged',done);
            resolve();
          }
          synth.addEventListener('voiceschanged',done);
        });
      }
      if (session !== token) return;
      const language = /[\u3400-\u9fff]/.test(text) ? 'zh' : 'en';
      const voice = synth.getVoices().find(v => v.localService && v.lang.toLowerCase().startsWith(language));
      if (!voice) throw new Error('未找到对应的本地语音，请先在系统中安装' + (language === 'zh' ? '中文' : '英文') + '语音包。');
      const chunks = passages(text);
      let at = 0;
      function next() {
        if (session !== token) return;
        if (current() !== page || at === chunks.length) return stop();
        const u = token.utterance = new SpeechSynthesisUtterance(chunks[at++]);
        u.voice = voice;
        u.lang = voice.lang;
        u.onend = next;
        u.onerror = () => {
          if (session !== token) return;
          stop();
          toast('朗读中断，可重新开始。', 'err');
        };
        try { synth.speak(u); } catch { u.onerror(); }
      }
      next();
    } catch (e) {
      if (session !== token) return;
      stop();
      toast(e.message || '无法朗读。', 'err');
    }
  };
  new MutationObserver(() => { if (!$('#desk').hidden) stop(); })
    .observe($('#desk'), {attributes:true, attributeFilter:['hidden']});
  window.addEventListener('pagehide', stop);
  return { stop };
}
