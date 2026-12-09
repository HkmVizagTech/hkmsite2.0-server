// Groups the many seva names donations carry ("Annadana Seva", "Anna Daan Seva", "Annadanaseva", "Feed 50 people",
// manual entries typed by hand...) into one name per seva, for reports such as the admin "Seva-wise Split".
// The donation records themselves are not changed. The first rule that matches wins; anything unmatched keeps its
// own name, so a new seva still shows up on its own.
const RULES = [
  ["Square Foot Seva", /square\s*f(oo|ee)t|sq\.?\s*ft/i],
  ["Brick Seva", /brick/i],
  ["Sadhu Bhojan Seva", /sadhu\s*bhojan/i],
  ["Annadana Seva", /anna\s*-?\s*da+n|annadan|subhojan|feed\s+\d+\s+people/i],
  ["Gau Seva", /\bgau\b|\bgo\s*seva|\bcows?\b/i],
  ["Gita Daan Seva", /gita/i],
  ["Deep Daan (Kartik)", /deep\s*-?\s*daan|deepotsav/i],
  ["Janmashtami Sevas", /janmashtami|makhan|naivedh?ya|pushpalankar|tulasi|chappan|japa\s*yagna|mandapa/i],
  ["Vastra & Alankara Seva", /vastra|alankara\b/i],
  ["Abhisheka Seva", /abhishek/i],
  ["Pitru Paksha", /pitru/i],
  ["Mandir Nirmana", /mandir\s*nirman/i],
  ["General Donation", /^(general( seva)?|manual entry|one-time|donate any other amount)$/i],
];

const sevaGroupOf = (name) => {
  const n = String(name || "").trim();
  if (!n) return "General Donation";
  for (const [group, rx] of RULES) if (rx.test(n)) return group;
  return n;
};

/** [{ name, value, count }] by raw seva name -> the same, merged by group, largest first, with the names merged. */
const groupSevaTotals = (rows) => {
  const by = new Map();
  for (const r of rows || []) {
    const g = sevaGroupOf(r.name);
    const cur = by.get(g) || { name: g, value: 0, count: 0, includes: [] };
    cur.value += Number(r.value) || 0;
    cur.count += Number(r.count) || 0;
    if (r.name && r.name !== g) cur.includes.push(r.name);
    by.set(g, cur);
  }
  return [...by.values()].sort((a, b) => b.value - a.value);
};

module.exports = { sevaGroupOf, groupSevaTotals };
