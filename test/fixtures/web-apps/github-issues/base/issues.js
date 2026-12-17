const paths = {
  menu: 'M2 3h12M2 8h12M2 13h12',
  code: 'M5 3 1 8l4 5M11 3l4 5-4 5',
  issue: 'M15 8A7 7 0 1 1 1 8a7 7 0 1 1 14 0M9 8a1 1 0 1 1-2 0 1 1 0 1 1 2 0',
  closed: 'M15 8A7 7 0 1 1 1 8a7 7 0 1 1 14 0M5 8l2 2 4-4',
  pull: 'M3 5v6M4.5 3.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0M4.5 12.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0M14 12.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0M12.5 11V6Q12.5 3 9 3H8m2-2L8 3l2 2',
  play: 'M15 8A7 7 0 1 1 1 8a7 7 0 1 1 14 0M6.5 5l4 3-4 3z',
  project: 'M1 2h14v12H1zM1 6h14M6 6v8',
  shield: 'M8 1 14 3v4q0 5-6 8-6-3-6-8V3zM8 5v3m0 3v.1',
  chart: 'M1 1v13h14M4 10l3-4 3 2 4-5',
  settings: 'M6 2V1h4v1l2 1 1-.5 2 3-1 1V9l1 1-2 3-1-.5-2 1V15H6v-1.5l-2-1-1 .5-2-3 1-1V6.5l-1-1 2-3 1 .5zM11 8a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  search: 'M11.5 6.5a5 5 0 1 1-10 0 5 5 0 1 1 10 0M10 10l5 5',
  assigned: 'M8 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0M1 14q0-5 4-5t4 5m1-12q5 3 0 6m1 1q4 0 4 5',
  plus: 'M2 8h12M8 2v12',
  clock: 'M15 8A7 7 0 1 1 1 8a7 7 0 1 1 14 0M8 4v4l3 2',
  tag: 'M1 1h7l7 7-7 7-7-7zM5 4.5a.5.5 0 1 1-1 0 .5.5 0 1 1 1 0',
  flag: 'M4 2h9l2 3-2 3H4zM7 8v7M7 1v1',
  layers: 'M1 5l7-4 7 4-7 4zM1 8l7 4 7-4M1 11l7 4 7-4',
  comment: 'M2 1.5h12q1 0 1 1v8q0 1-1 1H8l-4 3v-3H2q-1 0-1-1v-8q0-1 1-1z',
  inbox: 'M1 9l2-7h10l2 7v5H1zM1 9h4l1 2h4l1-2h4',
  collapse: 'M1 2h14v12H1zM6 2v12m6-8-2 2 2 2',
  sort: 'M1 4h8M1 8h6M1 12h4M12 2v12m-2-2 2 2 2-2',
  pin: 'M7 1l8 8-5 1-2 3-5-5 3-2zM5 11l-4 4',
  lock: 'M3 7h10v8H3zM5 7V4a3 3 0 0 1 6 0v3',
  close: 'M3 3l10 10M13 3 3 13',
};
function icon(name, size = 16) {
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
}

const users = ['mia-park', 'ravi-l', 'jasperw', 'noa-dev', 'marafox', 'oscar-j'];
function avatar(id, size = 22) {
  const bg = ['#91cfe8','#f3ad79','#bfc4ff','#f5bcd9','#a6dbac','#ecce77'][id];
  const hair = ['#292538','#29202e','#84462c','#432a40','#ab4527','#473425'][id];
  const skin = ['#f5bc92','#b97550','#f1b58e','#99543c','#ffceaa','#e7a77a'][id];
  return `<svg width="${size}" height="${size}" viewBox="0 0 32 32" role="img" aria-label="${users[id]}" class="avatar">
    <rect width="32" height="32" fill="${bg}"/>
    <rect x="6" y="3" width="20" height="${id % 2 ? 15 : 24}" rx="9" fill="${hair}"/>
    <path d="M2 33Q16 13 30 33" fill="${hair}"/>
    <rect x="8" y="6" width="16" height="19" rx="8" fill="${skin}"/>
    <path d="${id % 2 ? 'M7 13Q4 2 17 2T25 13L19 9 15 11 10 9Z' : 'M6 16Q6 3 15 3T26 15L16 9Z'}" fill="${hair}"/>
    <path d="M12 15v1m7-1v1m-5 4q2 1.5 4 0" stroke="#392633" stroke-width="1.6" fill="none" stroke-linecap="round"/>
  </svg>`;
}

const recent = document.querySelector('#recent');
const assigned = !recent;
const issues = [
  {title:'Export saved routes as GPX files', labels:['enhancement','export'], owner:0, comments:7},
  {title:'Document the offline cache size limit', labels:['documentation','good first issue'], owner:4, comments:1},
  {title:'Incorrect elevation gain on loop trails', labels:['bug'], owner:1, comments:11},
  {title:'Show distance markers on the elevation chart', labels:['enhancement','maps'], owner:3, comments:3},
  {title:'Improve contrast of waypoints in dark mode', labels:['accessibility'], owner:0, comments:5},
  {title:'Search returns duplicate trailheads', labels:['bug','search'], owner:5, comments:2},
  {title:'Add a sample itinerary to the quickstart', labels:['documentation'], owner:2, comments:0},
  {title:'Reduce memory usage when importing long tracks', labels:['performance'], owner:1, comments:14},
  {title:'Allow custom names for shared links', labels:['enhancement'], owner:4, comments:4},
  {title:'Update translations for the compass view', labels:['help wanted'], owner:0, comments:0},
  {title:'Keep the selected layer after reload', labels:['maps'], owner:2, comments:3, closed:true},
  {title:'Fix time zones in trip history', labels:['bug'], owner:0, comments:8, closed:true},
];
if (recent) issues.unshift(...JSON.parse(recent.textContent));
issues.forEach((issue, i) => {
  const index = i + (assigned ? 2 : 0);
  issue.number = 428 - index;
  issue.author = users[(index + 4) % users.length];
  issue.age = ['12 minutes','39 minutes','1 hour','3 hours','5 hours','8 hours','yesterday'][index] || (index - 5) + ' days';
  if (issue.age !== 'yesterday') issue.age += ' ago';
});

const tabs = [['code','Code'],['issue','Issues'],['pull','Pull requests'],['play','Actions'],['project','Projects'],['shield','Security and quality'],['chart','Insights'],['settings','Settings']];
const heading = document.querySelector('h1');
document.body.innerHTML = `
  <header>
    <div class="bar">
      <button class="square" id="menu" aria-label="Toggle sidebar">${icon('menu')}</button>
      <svg width="32" height="32" viewBox="0 0 32 32" fill="currentColor" aria-label="GitHub" role="img">
        <path d="M16 0a16 16 0 0 0-5 31.2q1 .2 1-1V27c-5 1.2-5-2-6-3q-3-2 0-1.6c2 .5 2 4 6 2.5q0-1.6 1-2.2C7 22 5 19 5 15q0-3 2-5Q6 8 7 5q2 0 5 2 4-1 8 0 3-2 5-2 1 3 0 5 2 2 2 5 0 7-8 7.7 1 1 1 3.3v4.2q0 1.2 1 1A16 16 0 0 0 16 0"/>
      </svg>
      <span>northline</span> <span class="slash">/</span> <strong>${icon('lock',13)} waypoint</strong>
      <button id="quick" aria-label="Search issues">${icon('search')} <span>Type <kbd>/</kbd> to search</span></button>
      <button class="square extra" aria-label="Create issue" id="create">${icon('plus')}</button>
      <a class="square extra" href="assigned.html" aria-label="Assigned to me">${icon('issue')}</a>
      <span class="square extra">${icon('pull')}</span><span class="square extra">${icon('inbox')}</span>
      ${avatar(0,32)}
    </div>
    <div class="tabs">${tabs.map(([key,title]) => `<span>${icon(key)}${title}${key === 'issue' ? '<small>12</small>' : ''}</span>`).join('')}</div>
  </header>
  <div class="layout">
    <aside>
      <nav aria-label="Issue views">
        <a href="index.html" ${assigned ? '' : 'aria-current="page"'}>${icon('issue')}Issues</a>
        <a href="assigned.html" ${assigned ? 'aria-current="page"' : ''}>${icon('assigned')}Assigned to me</a>
        <button data-query="author:mia-park">${icon('plus')}Created by me</button>
        <button data-query="sort:comments">${icon('comment')}Most discussed</button>
        <button data-query="">${icon('clock')}Recent activity</button>
        <hr>
        <button id="views">${icon('layers')}Views</button>
        <button data-query="label:maps">${icon('project')}Maps</button>
        <button data-query="label:bug">${icon('issue')}Bugs</button>
        <button data-list="labels">${icon('tag')}Labels</button>
      </nav>
      <button id="collapse">${icon('collapse')}Collapse sidebar</button>
    </aside>
    <main>
      <div class="heading">${heading.outerHTML}<button class="primary" id="new">New issue</button></div>
      <form role="search" id="search">
        <span class="syntax" aria-hidden="true"></span>
        <input aria-label="Filter issues" type="search" autocomplete="off" spellcheck="false">
        <button aria-label="Search">${icon('search')}</button>
      </form>
      <section aria-label="Issues">
        <div class="toolbar"></div>
        <div id="rows" aria-live="polite"></div>
      </section>
    </main>
  </div>
  <dialog></dialog>`;

const $ = selector => document.querySelector(selector);
const input = $('#search input');
const dialog = $('dialog');
const selected = new Set();
const initial = 'is:issue state:open' + (assigned ? ' assignee:@me' : '');
const colors = {
  bug:'red', critical:'urgent', enhancement:'cyan', 'help wanted':'green',
  documentation:'blue', 'good first issue':'purple', performance:'yellow',
  maps:'green', accessibility:'purple', search:'yellow', export:'blue',
};
function label(name) {
  return `<span class="label ${colors[name]}">${name}</span>`;
}
function escapeText(text) {
  const span = document.createElement('span');
  span.textContent = text;
  return span.innerHTML;
}
function render(query) {
  input.value = query;
  $('.syntax').innerHTML = escapeText(query).replace(/(\w+:)("[^"]*"|\S+)/g, '$1<mark>$2</mark>');
  const tokens = query.toLowerCase().match(/(?:[^\s"]|"[^"]*")+/g) || [];
  const closed = tokens.includes('state:closed') || tokens.includes('is:closed');
  const filtered = issues.filter(issue => tokens.every(token => {
    const [key, value] = token.replaceAll('"', '').split(':');
    switch (key) {
      case 'is': case 'state': case 'sort': return true;
      case 'author': return issue.author === value;
      case 'assignee': return users[issue.owner] === value || (value === '@me' && issue.owner === 0);
      case 'label': return issue.labels.includes(value);
      default: return (issue.title + ' #' + issue.number).toLowerCase().includes(token);
    }
  }));
  const visible = filtered.filter(issue => !!issue.closed === closed);
  const sort = tokens.find(token => token.startsWith('sort:'))?.slice(5);
  if (sort === 'comments') visible.sort((a,b) => b.comments - a.comments);
  if (sort === 'oldest') visible.reverse();
  const openCount = filtered.filter(issue => !issue.closed).length;
  if (!assigned) $('.tabs small').textContent = issues.filter(issue => !issue.closed).length;
  $('.toolbar').innerHTML = `
    <input type="checkbox" id="all" aria-label="Select all issues" ${visible.length ? '' : 'disabled'}>
    <button data-state="open" aria-pressed="${!closed}">Open <small>${openCount}</small></button>
    <button data-state="closed" aria-pressed="${closed}">Closed <small>${filtered.length - openCount}</small></button>
    <div class="filters">
      <button data-list="author">Author</button><button data-list="labels">Labels</button>
      <button data-list="assignee">Assignees</button>
      <button data-list="sort">${icon('sort')}${sort === 'comments' ? 'Comments' : sort === 'oldest' ? 'Oldest' : 'Newest'}</button>
    </div>`;
  $('#rows').innerHTML = visible.map(issue => `
    <article class="${closed ? 'closed' : ''} ${issue.pinned ? 'pinned' : ''}">
      <input type="checkbox" aria-label="Select issue #${issue.number}" value="${issue.number}" ${selected.has(issue.number) ? 'checked' : ''}>
      ${icon(closed ? 'closed' : 'issue')}
      <div class="content">
        <div class="summary">
          <button data-number="${issue.number}">${escapeText(issue.title)}</button>
          <div class="labels">
            ${issue.pinned ? '<strong>' + icon('pin',13) + 'Pinned</strong>' : ''}
            ${issue.labels.map(name => `<button data-label="${name}">${label(name)}</button>`).join('')}
          </div>
        </div>
        <div class="meta">#${issue.number} · ${issue.author} opened ${issue.age}</div>
      </div>
      <button class="owner" data-owner="${issue.owner}" title="Assigned to ${users[issue.owner]}">${avatar(issue.owner)}</button>
      <span class="comments">${issue.comments ? icon('comment') + issue.comments : ''}</span>
    </article>`).join('') || '<div class="empty"><strong>No results</strong>Try adjusting your search filters.</div>';
  updateSelection();
}
function updateSelection() {
  const checks = $('#rows').querySelectorAll('input');
  const count = [...checks].filter(box => box.checked).length;
  $('#all').checked = count > 0 && count === checks.length;
  $('#all').indeterminate = count > 0 && count < checks.length;
  document.querySelectorAll('article').forEach(row => row.classList.toggle('selected', row.querySelector('input').checked));
}
function filter(key, value) {
  const rest = input.value.replace(new RegExp('(?:^|\\s)' + key + ':("[^"]*"|\\S+)', 'gi'), '');
  render((rest + (value ? ' ' + key + ':' + (value.includes(' ') ? '"' + value + '"' : value) : '')).trim());
}
function show(title, content) {
  dialog.innerHTML = `<div class="heading"><h2>${escapeText(title)}</h2><button id="dismiss" aria-label="Close dialog">${icon('close')}</button></div>${content}`;
  $('#dismiss').onclick = () => dialog.close();
  dialog.showModal();
}
function menu(list) {
  const options = list === 'sort' ? ['newest','oldest','comments'] :
    list === 'labels' ? [...new Set(issues.flatMap(issue => issue.labels))] : users;
  show(list === 'sort' ? 'Sort by' : 'Filter by ' + list, options.map(item => `
    <button class="choice" data-value="${item}">${list === 'labels' ? label(item) : item}</button>
  `).join('') + '<button class="choice" data-value="">Clear filter</button>');
  dialog.querySelectorAll('.choice').forEach(choice => {
    choice.onclick = () => {
      filter(list === 'labels' ? 'label' : list, choice.dataset.value);
      dialog.close();
    };
  });
}
function createIssue() {
  show('New issue', '<form id="compose"><label>Title<input required maxlength="120" autofocus></label><button class="primary">Create issue</button></form>');
  $('#compose').onsubmit = event => {
    event.preventDefault();
    const title = $('#compose input').value.trim();
    if (!title) return;
    issues.unshift({title, number:issues[0].number + 1, author:users[0], owner:0, age:'just now', comments:0, labels:[]});
    dialog.close();
    render(initial);
  };
}
$('#new').onclick = $('#create').onclick = createIssue;
$('#menu').onclick = $('#collapse').onclick = () => document.body.classList.toggle('toggle');
$('#quick').onclick = () => input.select();
document.addEventListener('keydown', event => {
  if (event.key === '/' && event.target !== input && !dialog.open) {
    event.preventDefault();
    input.select();
  }
  if (event.key === 'Escape' && !dialog.open) document.body.classList.remove('toggle');
});
$('#search').onsubmit = event => {
  event.preventDefault();
  render(input.value);
};
input.onsearch = () => render(input.value);
input.oninput = () => $('.syntax').textContent = input.value;
$('#views').onclick = () => {
  show('Views', '<a class="choice" href="index.html">All issues</a><a class="choice" href="assigned.html">Assigned to me</a>');
};
document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  const data = button.dataset;
  if (data.query !== undefined) {
    render((initial + ' ' + data.query).trim());
    if (matchMedia('(max-width: 900px)').matches) document.body.classList.remove('toggle');
  }
  if (data.list) {
    if (matchMedia('(max-width: 900px)').matches) document.body.classList.remove('toggle');
    menu(data.list);
  }
  if (data.label) filter('label', data.label);
  if (data.owner) filter('assignee', users[data.owner]);
  if (data.state) {
    input.value = input.value.replace(/is:(open|closed)/gi, '');
    filter('state', data.state);
  }
  if (data.number) {
    const issue = issues.find(item => item.number === Number(data.number));
    show(issue.title, `<p>#${issue.number} · ${issue.author} opened ${issue.age}</p>
      <p>${issue.labels.map(label).join(' ')}</p>
      <p>Assigned to ${users[issue.owner]} · ${issue.comments} comments</p>
      <button class="primary" id="resolve">${issue.closed ? 'Reopen' : 'Close'} issue</button>`);
    $('#resolve').onclick = () => {
      issue.closed = !issue.closed;
      dialog.close();
      render(input.value);
    };
  }
});
$('section').onchange = event => {
  if (event.target === $('#all')) {
    $('#rows').querySelectorAll('input').forEach(box => box.checked = event.target.checked);
  }
  $('#rows').querySelectorAll('input').forEach(box => {
    if (box.checked) selected.add(Number(box.value));
    else selected.delete(Number(box.value));
  });
  updateSelection();
};
render(initial);
