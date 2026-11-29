// Agent Works robots: built from Eva's character sheet (dark face screen, mint eyes, ears, small body),
// with a grey metal shell and a hard hat in the project's colour. The face shows the ticket's status.

/** @param {"work"|"alert"|"deploy"|"queued"|"happy"|"excited"|"sleepy"} expr */
export function bot(expr, hat = "#ffc21a", size = 100) {
  const mint = expr === "sleepy" || expr === "queued" ? "#3f8f73" : "#7cf2c4";
  const shell = "#8a949e";
  const line = "#3a4149";
  const eyes = (dy = 0, h = 21.1) =>
    [59.4, 124]
      .map(
        (x) => `<rect x="${x - 6}" y="${52 + dy}" width="28.6" height="${h + 12}" rx="7" fill="${mint}" opacity=".14"/>
      <rect x="${x}" y="${58 + dy}" width="16.6" height="${h}" rx="1.5" fill="${mint}"/>`,
      )
      .join("");
  let face = "";
  let extra = "";
  switch (expr) {
    case "work": // eyes down on the laptop, focused mouth
      face = eyes(10, 15) + `<path d="M94 104h12" stroke="${mint}" stroke-width="4" stroke-linecap="round"/>`;
      extra = `<g transform="translate(118 150)"><rect width="56" height="34" rx="5" fill="#2a2f36"/><rect x="5" y="5" width="46" height="22" rx="2" fill="#18323a"/><path class="typing" d="M10 12h22M10 18h30" stroke="${mint}" stroke-width="2" opacity=".8"/></g>`;
      break;
    case "alert": // wide eyes, question bubble (and the beacon on the hat, below)
      face = eyes(-4, 27) + `<circle cx="100" cy="106" r="5" fill="none" stroke="${mint}" stroke-width="3.5"/>`;
      extra = `<g transform="translate(150 -14)"><rect width="46" height="40" rx="14" fill="#f2c27a"/><path d="M10 40l2 10 9-10z" fill="#f2c27a"/><text x="23" y="30" text-anchor="middle" font-family="Space Grotesk, sans-serif" font-weight="700" font-size="28" fill="#7a4a05">?</text></g>`;
      break;
    case "deploy": // carrying a parcel
      face = eyes(0) + `<path d="M90 100q10 6 20 0" fill="none" stroke="${mint}" stroke-width="4" stroke-linecap="round"/>`;
      extra = `<g transform="translate(64 150)"><rect width="72" height="40" rx="5" fill="#e0b97a" stroke="#a8814a" stroke-width="2.5"/><path d="M36 0v40M0 14h72" stroke="#a8814a" stroke-width="2.5"/></g>`;
      break;
    case "happy": // live for review
      face = eyes(0) + `<path d="M88 99q12 10 24 0" fill="none" stroke="${mint}" stroke-width="4" stroke-linecap="round"/>`;
      extra = `<g transform="translate(150 -6)"><rect width="44" height="28" rx="8" fill="#0b6760"/><path d="M12 14l7 7 13-13" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></g>`;
      break;
    case "excited": // shipping
      face =
        [58.4, 123].map((x) => `<path d="M${x} 77l9.3-15 9.3 15" fill="none" stroke="${mint}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>`).join("") +
        `<path d="M86 94h28a14 13 0 0 1-28 0z" fill="${mint}"/>`;
      extra = `<path d="M22 17q1.8 7.2 9 9q-7.2 1.8-9 9q-1.8-7.2-9-9q7.2-1.8 9-9z" fill="#f2c27a"/><path d="M182 13q1.4 5.6 7 7q-5.6 1.4-7 7q-1.4-5.6-7-7q5.6-1.4 7-7z" fill="${mint}"/>`;
      break;
    default: // queued / sleepy / idle
      face =
        [59.4, 124].map((x) => `<path d="M${x} 70q8.3 6 16.6 0" fill="none" stroke="${mint}" stroke-width="4" stroke-linecap="round"/>`).join("") +
        `<circle cx="100" cy="100" r="3.5" fill="none" stroke="${mint}" stroke-width="3"/>`;
      extra = `<text x="150" y="26" font-family="Space Grotesk, sans-serif" font-size="22" font-weight="700" fill="#a3adb7">z</text><text x="168" y="12" font-family="Space Grotesk, sans-serif" font-size="15" font-weight="700" fill="#a3adb7">z</text>`;
  }
  const beacon =
    expr === "alert"
      ? `<g transform="translate(0 -24)"><circle class="beam" cx="100" cy="9" r="26" fill="#ff7a1a" opacity=".35"/><rect class="beacon" x="88" y="-2" width="24" height="22" rx="6" fill="#ff7a1a"/><rect x="84" y="16" width="32" height="8" rx="2" fill="${line}"/></g>`
      : "";
  return `<svg class="robot" width="${size}" height="${Math.round(size * 0.96)}" viewBox="0 0 200 192" aria-hidden="true">
    <rect x="6" y="70" width="14" height="32" rx="6" fill="${shell}" stroke="${line}" stroke-width="3"/>
    <rect x="180" y="70" width="14" height="32" rx="6" fill="${shell}" stroke="${line}" stroke-width="3"/>
    <rect x="88" y="140" width="24" height="10" fill="${line}"/>
    <rect x="54" y="146" width="92" height="42" rx="16" fill="${shell}" stroke="${line}" stroke-width="3"/>
    <rect x="54" y="160" width="92" height="10" fill="${hat}" opacity=".9"/><circle cx="100" cy="165" r="5" fill="${mint}"/>
    <rect x="16" y="30" width="168" height="112" rx="34" fill="${shell}" stroke="${line}" stroke-width="3"/>
    <rect x="30" y="44" width="140" height="84" rx="22" fill="#0b0e12"/>
    <path d="M28 36 Q28 -2 100 -4 Q172 -2 172 36 Z" fill="${hat}" stroke="${line}" stroke-width="3"/>
    <rect x="12" y="29" width="176" height="11" rx="5.5" fill="${hat}" stroke="${line}" stroke-width="3"/>
    <path d="M100 -3 V29" stroke="rgba(0,0,0,.18)" stroke-width="10"/>
    ${beacon}${face}${extra}</svg>`;
}
