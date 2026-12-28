// Marks which parts of `a` do not appear in `b`, by line and then by word.

function lcs(a, b) {
  const w = b.length + 1;
  const t = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      t[i * w + j] = a[i] === b[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
  const pairs = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) pairs.push([i++, j++]);
    else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) i++;
    else j++;
  }
  return pairs;
}

function match(a, b) {
  let s = 0, ea = a.length, eb = b.length;
  const pairs = [];
  while (s < ea && s < eb && a[s] === b[s]) pairs.push([s, s++]);
  const tail = [];
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) tail.push([--ea, --eb]);
  if ((ea - s) * (eb - s) <= 4e6)
    for (const [i, j] of lcs(a.slice(s, ea), b.slice(s, eb))) pairs.push([i + s, j + s]);
  return pairs.concat(tail.reverse());
}

function words(a, b) {
  const x = a.match(/\w+|\W/g) || [], y = b.match(/\w+|\W/g) || [];
  const same = new Set(match(x, y).map((p) => p[0]));
  const out = [];
  x.forEach((text, i) => {
    const changed = !same.has(i);
    if (out.length && out.at(-1).changed === changed) out.at(-1).text += text;
    else out.push({ text, changed });
  });
  return out;
}

// Returns one entry per line of `a`: { changed, parts: [{ text, changed }] }
export function diff(aText, bText) {
  const a = aText.split("\n"), b = bText.split("\n");
  const pairs = [...match(a, b), [a.length, b.length]];
  const out = [];
  let i = 0, j = 0;
  for (const [pi, pj] of pairs) {
    const paired = pi - i === pj - j;
    for (; i < pi; i++, j++)
      out.push({ changed: true, parts: paired ? words(a[i], b[j]) : [{ text: a[i], changed: true }] });
    if (pi < a.length) out.push({ changed: false, parts: [{ text: a[pi], changed: false }] });
    i = pi + 1;
    j = pj + 1;
  }
  return out;
}
