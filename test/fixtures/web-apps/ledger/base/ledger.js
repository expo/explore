const icons = {
  overview: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  transfer: "M3 8h17l-4-4 M21 16H4l4 4",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  up: "M5 18 18 5M6 5h12v12",
  date: "M4 5h16v16H4z M4 10h16 M8 3v4 M16 3v4",
  search: "M17 10a7 7 0 1 0-14 0 7 7 0 1 0 14 0 M15 15l6 6",
  bank: "M2 9 12 3l10 6z M6 12v6m6-6v6m6-6v6M3 21h18",
  savings: "M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0 M15 9h-4a1.5 1.5 0 0 0 0 3h2a1.5 1.5 0 0 1 0 3H9m3-8v2m0 6v2",
  card: "M3 5h18v14H3z M3 10h18 M6 15h3",
  bloom: "M12 12C-1 13 3 1 12 12S25 11 12 12 M12 12C11-1 23 3 12 12S13 25 12 12",
  peak: "M2 19 10 5l8 14H2 M13 10l3-5 6 11",
  wave: "M3 9Q7 5 12 9T21 9M3 15Q7 11 12 15T21 15",
  box: "M3 7l9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5M12 12v10",
  sun: "M12 2v20M2 12h20M5 5l14 14M5 19 19 5",
  cafe: "M4 9h13v4a6 6 0 0 1-6 6h-1a6 6 0 0 1-6-6z M17 10h2a3 3 0 0 1 0 6h-2M8 3v2m5-2v2",
  bolt: "M14 2 4 14h7l-1 8 10-13h-7z",
};

function icon(name) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" class="icon"><path d="${icons[name]}"/></svg>`;
}

const money = value => value.toLocaleString("en-US", { style: "currency", currency: "USD" });
const accounts = [
  ["Checking", "bank", 12450.1],
  ["Savings", "savings", 38400],
  ["Credit card", "card", -2021.45],
];
const overview = document.querySelector(".reports");
document.body.insertAdjacentHTML("afterbegin", `
  <aside>
    <a class="brand" href="index.html">
      <svg width="30" height="30" viewBox="0 0 30 30" fill="currentColor" aria-hidden="true">
        <path d="M1 6 10 1v17l-9 5zM12 6l9-5v11l-9 5zM4 24l25-14v9L12 29z"/>
      </svg>Ledger
    </a>
    <nav>
      <a href="index.html" ${overview ? 'aria-current="page"' : ""}>${icon("overview")}Overview</a>
      <a href="transactions.html" ${overview ? "" : 'aria-current="page"'}>${icon("transfer")}Transactions</a>
    </nav>
    <div class="accounts">
      <h2>Accounts</h2>
      ${accounts.map(([name, symbol, amount]) => `
        <a href="transactions.html?account=${encodeURIComponent(name)}">
          <span class="badge ${symbol}">${icon(symbol)}</span>
          <span>${name}<small>${money(amount)}</small></span>
        </a>`).join("")}
    </div>
    <div class="profile"><b>JM</b><span>Jamie Morgan<small>Personal workspace</small></span></div>
  </aside>`);
document.querySelectorAll("[data-icon]").forEach(el => el.outerHTML = icon(el.dataset.icon));

// Daily closing balances in thousands of dollars, ending June 30.
const june = [39.4,39.9,39.6,40.2,39.7,41.6,42.2,42.1,41.3,41.4,43.5,44.2,44,43.2,43.4,
  42.1,41.7,41.9,42.4,42.2,45.8,46.6,46.1,46.9,46.7,47.5,47.2,46.8,48,48.82865];
const quarter = [
  31,30.7,31.4,32.8,32.7,32.3,31.8,31.5,32.6,34.4,34,35.5,35,36,36.4,36,37.6,38.4,38,
  40.1,41.3,41.1,40.6,41.8,42.4,41.3,41.6,42.6,43,43.8,43.4,43.1,42.6,43.7,44,44.8,
  44.3,43.5,43,44.1,43.6,42,41.5,41,39,38.8,38,37.5,37,36.2,35.8,36,35.6,36.5,36.9,37.5,
  37.3,38.4,39.5,39.7,...june,
];
const periods = {
  7: { labels: ["Jun 24", "Jun 26", "Jun 28", "Jun 30"], floor: 46, step: 1, costs: [370,210,135,107] },
  30: { labels: ["Jun 1", "Jun 8", "Jun 15", "Jun 22", "Jun 30"], floor: 38, step: 3, costs: [1800,914,708,458] },
  90: { labels: ["Apr 2", "Apr 24", "May 16", "Jun 7", "Jun 30"], floor: 30, step: 5, costs: [5400,2280,3210,2610] },
};
const categories = ["Housing", "Food & dining", "Shopping", "Other"];

function renderReports(days) {
  const { labels, floor, step, costs } = periods[days];
  const values = quarter.slice(-days);
  const total = values.at(-1) * 1000;
  const growth = (total / (values[0] * 1000) - 1) * 100;
  document.querySelector("#interval").innerHTML = `${icon("date")}${labels[0]} – Jun 30, 2026`;
  const points = values.map((value, i) => [i * 600 / (days - 1), 200 - (value - floor) * 50 / step]);
  const curve = points.reduce((path, [x, y], i) => {
    if (!i) return `M0 ${y}`;
    const [prevX, prevY] = points[i - 1];
    const mid = (prevX + x) / 2;
    return `${path} C${mid} ${prevY} ${mid} ${y} ${x} ${y}`;
  }, "");
  document.querySelector("#balance").innerHTML = `
    <h2>Total balance</h2>
    <div class="amount">${money(total)}<span>${icon("up")}${growth.toFixed(1)}%</span></div>
    <div class="plot">
      ${[4,3,2,1,0].map(n => `<div class="gridline"><span>$${floor + step * n}k</span></div>`).join("")}
      <svg role="img" aria-label="Balance over ${days} days, from ${money(values[0]*1000)} to ${money(total)}" viewBox="0 0 600 200" preserveAspectRatio="none">
        <defs><linearGradient id="wash" x2="0" y2="1">
          <stop stop-color="currentColor" stop-opacity=".32"/>
          <stop offset="1" stop-color="currentColor" stop-opacity=".02"/>
        </linearGradient></defs>
        <path fill="url(#wash)" d="${curve} L600 200H0Z"/>
        <path fill="none" stroke="currentColor" stroke-width="3" vector-effect="non-scaling-stroke" d="${curve}"/>
      </svg>
      <b style="top:${points.at(-1)[1]/2}%"></b>
    </div>
    <div class="axis">${labels.map(label => `<span>${label}</span>`).join("")}</div>`;

  const spent = costs.reduce((sum, cost) => sum + cost, 0);
  let start = 0;
  const arcs = costs.map((cost, i) => {
    const size = cost / spent * 100;
    const arc = `<circle cx="60" cy="60" r="51" pathLength="100" stroke="var(--c${i})"
      stroke-dasharray="${size - 0.65} 100" stroke-dashoffset="-${start}"/>`;
    start += size;
    return arc;
  });
  document.querySelector("#spending").innerHTML = `
    <h2>Spending by category</h2>
    <div class="ring">
      <svg aria-hidden="true" viewBox="0 0 120 120">${arcs.join("")}</svg>
      <span>Total spent</span><strong>${money(spent).slice(0, -3)}</strong>
    </div>
    <div class="legend">${categories.map((name, i) => `
      <div><i style="background:var(--c${i})"></i>${name}<b>${money(costs[i]).slice(0,-3)}</b></div>`).join("")}</div>`;
}

// Days before June 30, merchant, mark, category, account index, signed USD.
const transactions = [
  [0, "Bloom Market", "bloom", "Groceries", 2, -86.24],
  [0, "Summit Studio", "peak", "Payroll", 0, 3240],
  [1, "Ripple Audio", "wave", "Entertainment", 2, -12.99],
  [1, "Parcel Supply", "box", "Shopping", 0, -147.5],
  [2, "Daylight Power", "sun", "Utilities", 0, -112.08],
  [3, "Ember Coffee", "cafe", "Dining", 2, -8.75],
  [5, "Flash Transit", "bolt", "Transport", 2, -28.45],
  [6, "Harbor Bank", "bank", "Interest", 1, 45.33],
  [8, "Bloom Market", "bloom", "Groceries", 2, -72.42],
  [10, "Parcel Supply", "box", "Shopping", 0, -88.25],
  [14, "Summit Studio", "peak", "Payroll", 0, 3240],
  [18, "Ember Coffee", "cafe", "Dining", 2, -11.5],
  [26, "Flash Transit", "bolt", "Transport", 2, -21.85],
  [36, "Harbor Bank", "bank", "Interest", 1, 43.12],
  [47, "Summit Studio", "peak", "Payroll", 0, 3240],
  [63, "Harbor Bank", "bank", "Interest", 1, 42.31],
  [77, "Daylight Power", "sun", "Utilities", 0, -98.5],
];

function renderTable(rows) {
  const body = rows.map(([age, merchant, mark, category, account, amount]) => {
    const date = new Date(2026, 5, 30 - age).toLocaleDateString("en-US", { month: "short", day: "numeric" });
    return `<tr>
      <th scope="row"><div class="merchant"><span class="badge ${mark}">${icon(mark)}</span>
        <span>${merchant}<small>${category} · ${date}</small></span></div></th>
      <td>${category}</td>
      <td>${accounts[account][0]}</td>
      <td>${date}</td>
      <td class="${amount > 0 ? 'income' : ''}">${amount > 0 ? '+' : '−'}${money(Math.abs(amount))}</td>
    </tr>`;
  });
  document.querySelector("#entries").innerHTML = rows.length ? `
    <table aria-label="Transactions">
      <thead><tr><th>Merchant</th><th>Category</th><th>Account</th><th>Date</th><th>Amount</th></tr></thead>
      <tbody>${body.join("")}</tbody>
    </table>` : "<p>No transactions match these filters.</p>";
}

if (overview) {
  const buttons = document.querySelectorAll(".period button");
  for (const button of buttons) {
    button.onclick = () => {
      for (const item of buttons) item.setAttribute("aria-pressed", item === button);
      renderReports(Number(button.value));
    };
  }
  renderReports(Number(document.querySelector('[aria-pressed="true"]').value));
  renderTable(transactions.slice(0, 7));
} else {
  const account = document.querySelector("#account");
  const days = document.querySelector("#days");
  const search = document.querySelector("input");
  const initial = new URLSearchParams(location.search).get("account");
  if (accounts.some(([name]) => name === initial)) account.value = initial;
  function filter() {
    renderTable(transactions.filter(([age, merchant, , , index]) =>
      age < Number(days.value) && (!account.value || account.value === accounts[index][0]) &&
      merchant.toLowerCase().includes(search.value.trim().toLowerCase())));
  }
  document.querySelector(".filters").oninput = filter;
  filter();
}
