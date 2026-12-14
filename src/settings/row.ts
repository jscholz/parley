/**
 * @fileoverview The Settings row — one anatomy for every setting.
 *
 *   .row
 *     .row-text      label, and a muted one-line description (.hint) under it
 *     .row-control   exactly ONE control, at the row's right edge
 *
 * index.html writes this markup by hand for Parley's own settings; anything
 * built at runtime (rows the agent publishes over /v1/settings/schema,
 * storage policy) goes through `settingRow` so it is the same DOM and picks
 * up the same CSS — a fork's extra rows look native without a line of
 * styling. `wide` is for multi-line editors (chip lists): the control sits
 * under the label at full width instead of in the right-hand column.
 *
 * A slider is `sliderControl`: the range at a fixed width with its value
 * readout to its right. Same rule in every section (styles/app.css
 * "Settings rows").
 */

export interface SettingRowOptions {
  label: string;
  description?: string;
  /** id of the control the label points at. Omit for a value line. */
  forId?: string;
  /** Control under the label at full width (chip lists, long editors). */
  wide?: boolean;
  /** id for the description element (aria-describedby targets, live status). */
  descriptionId?: string;
}

export interface SettingRow {
  row: HTMLDivElement;
  label: HTMLLabelElement;
  control: HTMLDivElement;
  hint: HTMLSpanElement | null;
}

export function settingRow(opts: SettingRowOptions, ...controls: (Node | null | undefined)[]): SettingRow {
  const row = document.createElement('div');
  row.className = opts.wide ? 'row row-wide' : 'row';
  const text = document.createElement('div');
  text.className = 'row-text';
  const label = document.createElement('label');
  label.textContent = opts.label;
  if (opts.forId) label.htmlFor = opts.forId;
  text.appendChild(label);
  let hint: HTMLSpanElement | null = null;
  if (opts.description) {
    hint = document.createElement('span');
    hint.className = 'hint';
    if (opts.descriptionId) hint.id = opts.descriptionId;
    hint.textContent = opts.description;
    text.appendChild(hint);
  }
  const control = document.createElement('div');
  control.className = 'row-control';
  for (const c of controls) if (c) control.appendChild(c);
  row.append(text, control);
  return { row, label, control, hint };
}

/** The value readout that sits to the right of a slider. */
export function sliderReadout(text: string): HTMLSpanElement {
  const val = document.createElement('span');
  val.className = 'val';
  val.textContent = text;
  return val;
}
