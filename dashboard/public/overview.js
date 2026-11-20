(function () {
  const el = document.getElementById('trend');
  if (!el || typeof Chart === 'undefined') return;
  const runs = JSON.parse(el.dataset.runs || '[]');
  if (!runs.length) return;
  const labels = runs.map((r) => `${r.p} ${new Date(r.t).toLocaleDateString('es-CL', { day: '2-digit', month: '2-digit' })}`);
  new Chart(el, {
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Creados', data: runs.map((r) => r.c), backgroundColor: '#4cc38a' },
        { label: 'Actualizados', data: runs.map((r) => r.u), backgroundColor: '#5b8def' },
        { label: 'Fallidos', data: runs.map((r) => r.f), backgroundColor: '#ff6b72' },
      ],
    },
    options: { responsive: true, scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true } } },
  });
})();
