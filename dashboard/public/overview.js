(function () {
  const el = document.getElementById('trend');
  if (!el || typeof Chart === 'undefined') return;
  const runs = JSON.parse(el.dataset.runs || '[]');
  if (!runs.length) return;
  const css = getComputedStyle(document.documentElement);
  const tone = (v) => `hsl(${css.getPropertyValue(v).trim()})`;
  Chart.defaults.color = tone('--muted-foreground');
  Chart.defaults.borderColor = tone('--border');
  Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
  const labels = runs.map((r) => `${r.p} ${new Date(r.t).toLocaleDateString('es-CL', { day: '2-digit', month: '2-digit' })}`);
  new Chart(el, {
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Creados', data: runs.map((r) => r.c), backgroundColor: tone('--success'), borderRadius: 2 },
        { label: 'Actualizados', data: runs.map((r) => r.u), backgroundColor: tone('--muted-foreground'), borderRadius: 2 },
        { label: 'Fallidos', data: runs.map((r) => r.f), backgroundColor: tone('--destructive'), borderRadius: 2 },
      ],
    },
    options: { responsive: true, scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true } } },
  });
})();
