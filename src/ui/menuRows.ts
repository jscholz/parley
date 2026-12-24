type Option = { value: string; label: string; short?: string; description?: string };
export const callOptions = [
  { value: 'realtime', label: 'Realtime', description: 'Talk naturally and interrupt at any time.' },
  { value: 'turn-based', label: 'Turn-based', description: 'You speak, then the agent replies.' },
];
export const agentOptions = [
  { value: 'none', label: 'Not included', description: 'Record only.' },
  { value: 'addressed', label: 'Speaks when addressed', short: 'When addressed', description: 'Answers when someone says its name.' },
  { value: 'free', label: 'Speaks freely', short: 'Freely', description: 'Joins the conversation on its own.' },
];
export function agentChoice(include: boolean, speak: string) {
  return include ? (speak === 'free' ? 'free' : 'addressed') : 'none';
}
export function agentSettings(choice: string, previous: string) {
  return { include: choice !== 'none', speak: choice === 'none' ? previous : choice };
}

const paths = {
  camera: '<rect x="3" y="6" width="13" height="12" rx="2.5"/><path d="M16 10.5l5-3v9l-5-3"/>',
  agent: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 19c.8-3.4 3.3-5 6.5-5s5.7 1.6 6.5 5M19 8v6M16 11h6"/>',
  privacy: '<path d="M3 3l18 18M10.5 6.2A8.6 8.6 0 0112 6c5 0 8.5 4.5 9.5 6-.5.8-1.6 2.3-3.2 3.6M6.3 7.8C4.3 9.2 3 11 2.5 12c1 1.5 4.5 6 9.5 6 1.3 0 2.5-.3 3.6-.8"/>',
  voice: '<path d="M3 9h4l5-5v16l-5-5H3zM16 8q4 4 0 8m3-11q6 7 0 14"/>',
  style: '<path d="M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 018 0v3m-4 4v3"/>',
  adjust: '<path d="M4 7h4m4 0h8M4 17h8m4 0h4"/><circle cx="10" cy="7" r="2"/><circle cx="14" cy="17" r="2"/>',
  arrow: '<path d="M9 5l7 7-7 7"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
};
function glyph(name: keyof typeof paths) {
  return '<svg aria-hidden="true" viewBox="0 0 24 24" class="menu-' + name + '">' + paths[name] + '</svg>';
}
export function menuRow(button: HTMLButtonElement, icon: keyof typeof paths, label: string, toggle = true) {
  button.type = 'button';
  button.classList.add('menu-row');
  button.innerHTML = glyph(icon) + '<span class="menu-label"></span>' +
    (toggle ? '<span class="menu-switch" aria-hidden="true"></span>' : '<span class="menu-value"></span>' + glyph('arrow'));
  button.querySelector('.menu-label')!.textContent = label;
  if (toggle) button.setAttribute('role', 'switch');
  return button;
}

export function optionKey(key: string, index: number, count: number) {
  if (key === 'Escape' || key === 'ArrowLeft') return 'close';
  // The trigger sits outside the enabled option list.
  if (index === -1) {
    if (['Enter', ' ', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) return 'open';
    return;
  }
  if (key === 'Enter' || key === ' ') return 'pick';
  if (key === 'ArrowDown') return (index + 1) % count;
  if (key === 'ArrowUp') return (index + count - 1) % count;
}

export function choiceRow(host: HTMLElement, icon: keyof typeof paths, label: string, options: Option[], pick: (value: string) => void) {
  const trigger = menuRow(document.createElement('button'), icon, label, false);
  trigger.setAttribute('aria-expanded', 'false');
  const panel = document.createElement('div');
  panel.className = 'menu-options';
  panel.setAttribute('role', 'radiogroup');
  panel.setAttribute('aria-label', label);
  panel.hidden = true;
  host.append(trigger, panel);
  function close() {
    panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
  }
  const buttons = options.map(option => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'menu-row';
    button.setAttribute('role', 'radio');
    button.tabIndex = -1;
    button.dataset.value = option.value;
    button.innerHTML = '<span class="menu-label"></span>' + glyph('check');
    const text = button.querySelector('span')!;
    text.textContent = option.label;
    if (option.description) {
      const sub = document.createElement('small');
      sub.textContent = option.description;
      text.append(sub);
    }
    button.onclick = () => { close(); trigger.focus(); pick(option.value); };
    panel.append(button);
    return button;
  });
  const enabled = () => buttons.filter(b => !b.disabled && !b.hidden);
  function focusOption(option: HTMLButtonElement) {
    for (const button of buttons) button.tabIndex = button === option ? 0 : -1;
    option.focus();
  }
  function open() {
    const list = enabled();
    if (!list.length) return;
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    focusOption(list.find(b => b.getAttribute('aria-checked') === 'true') ?? list[0]);
  }
  trigger.onclick = () => panel.hidden ? open() : close();
  function closeAndFocus() {
    if (panel.hidden) return false;
    close();
    trigger.focus();
    return true;
  }
  host.addEventListener('keydown', e => {
    const list = enabled();
    const index = list.indexOf(e.target as HTMLButtonElement);
    if (index < 0 && e.target !== trigger) return;
    const action = optionKey(e.key, index, list.length);
    if (action === undefined || (action === 'close' && panel.hidden)) return;
    e.preventDefault();
    e.stopPropagation();
    if (action === 'close') closeAndFocus();
    else if (action === 'open') open();
    else if (action === 'pick') list[index].click();
    else focusOption(list[action]);
  });
  host.addEventListener('focusout', e => {
    if (e.relatedTarget && !host.contains(e.relatedTarget as Node)) close();
  });
  function paint(value: string, currentLabel = label) {
    trigger.querySelector('.menu-label')!.textContent = currentLabel;
    panel.setAttribute('aria-label', currentLabel);
    const option = options.find(o => o.value === value);
    trigger.querySelector('.menu-value')!.textContent = option?.short ?? option?.label ?? value;
    buttons.forEach(b => b.setAttribute('aria-checked', String(b.dataset.value === value)));
  }
  return { trigger, buttons, paint, close, closeAndFocus };
}
