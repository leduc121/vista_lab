// Small Python code editor for the dark theme: line numbers and syntax colours behind a transparent <textarea>. No editor dependency.
const TOKEN = /(#[^\n]*)|("""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?)|\b(False|None|True|and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield)\b|\b(robot)\b|\b(print|range|len|int|float|str|abs|min|max|round|enumerate)(?=\s*\()|\b(\d+(?:\.\d+)?)\b/g;
const CLASSES = ['comment', 'string', 'keyword', 'robot', 'builtin', 'number'];

const escape = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** HTML for the highlight layer. Everything from the program is escaped; only fixed class names are added. */
export function highlightPython(source) {
  let html = '';
  let end = 0;
  for (const match of String(source).matchAll(TOKEN)) {
    const kind = CLASSES[match.slice(1).findIndex((group) => group !== undefined)];
    html += `${escape(source.slice(end, match.index))}<span class="py-${kind}">${escape(match[0])}</span>`;
    end = match.index + match[0].length;
  }
  return `${html}${escape(String(source).slice(end))}\n`;
}

export const lineNumbers = (source) => Array.from({ length: String(source).split('\n').length }, (_, i) => i + 1).join('\n');

/** Turns `<div class="code-editor"><textarea></div>` into the editor. Returns `refresh()` for programmatic value changes. */
export function mountCodeEditor(textarea) {
  const doc = textarea.ownerDocument;
  const frame = textarea.parentElement;
  const gutter = doc.createElement('pre');
  const body = doc.createElement('div');
  const layer = doc.createElement('pre');
  gutter.className = 'code-gutter'; gutter.setAttribute('aria-hidden', 'true');
  body.className = 'code-body';
  layer.className = 'code-highlight'; layer.setAttribute('aria-hidden', 'true');
  textarea.wrap = 'off';
  body.append(layer, textarea);
  frame.replaceChildren(gutter, body);
  const follow = () => { layer.scrollTop = textarea.scrollTop; layer.scrollLeft = textarea.scrollLeft; gutter.scrollTop = textarea.scrollTop; };
  const refresh = () => { layer.innerHTML = highlightPython(textarea.value); gutter.textContent = `${lineNumbers(textarea.value)}\n`; follow(); };
  textarea.addEventListener('input', refresh);
  textarea.addEventListener('scroll', follow);
  textarea.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab' || event.shiftKey || textarea.readOnly) return;   // Shift+Tab still leaves the editor
    event.preventDefault();
    textarea.setRangeText('    ', textarea.selectionStart, textarea.selectionEnd, 'end');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  refresh();
  return refresh;
}
