/*
================================================================
 gauge.js — the pressure-gauge ring used everywhere a dashboard
 would normally show a generic donut chart. It's drawn to sweep
 like a real analog gauge (270° arc, needle-style tick), so every
 status readout — uptime %, tank pressure, alert load — reads
 back to the plant's own instrument rather than a stock chart.
================================================================
 Usage:
   renderGauge(document.getElementById('slot'), {
     value: 82, max: 100, label: 'Uptime', color: '#1F6D45', unit: '%'
   });
================================================================
*/

function renderGauge(container, { value, max = 100, label = '', color = '#1F6D45', unit = '' }) {
  const pct = Math.max(0, Math.min(1, value / max));
  const startAngle = -225; // degrees, gauge sweeps 270° total (like a real dial)
  const sweep = 270 * pct;
  const r = 34, cx = 40, cy = 40;

  function polar(angleDeg) {
    const a = (angleDeg * Math.PI) / 180;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  }
  function arcPath(a0, a1) {
    const [x0, y0] = polar(a0);
    const [x1, y1] = polar(a1);
    const largeArc = a1 - a0 > 180 ? 1 : 0;
    return `M ${x0} ${y0} A ${r} ${r} 0 ${largeArc} 1 ${x1} ${y1}`;
  }

  const trackPath = arcPath(startAngle, startAngle + 270);
  const valuePath = sweep > 0 ? arcPath(startAngle, startAngle + sweep) : '';

  container.innerHTML = `
    <div class="gauge-wrap">
      <svg width="80" height="80" viewBox="0 0 80 80">
        <path d="${trackPath}" fill="none" stroke="#E1E8DC" stroke-width="7" stroke-linecap="round" />
        ${valuePath ? `<path d="${valuePath}" fill="none" stroke="${color}" stroke-width="7" stroke-linecap="round" />` : ''}
        <text x="40" y="44" text-anchor="middle" font-family="Sora, sans-serif" font-weight="700" font-size="15" fill="#16241C">${Math.round(value)}${unit}</text>
      </svg>
      <div class="gauge-label">${label}</div>
    </div>
  `;
}
