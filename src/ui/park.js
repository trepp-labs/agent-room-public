const inbox = document.getElementById('lane9-inbox');
const list = inbox.querySelector('#lane9-list');
const detail = inbox.querySelector('#lane9-detail');
const status = inbox.querySelector('[role="status"]');
const houseTime = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});
const houseHour = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23',
});

const strip = document.createElement('details');
strip.id = 'parked-strip';
strip.hidden = true;
strip.innerHTML = '<summary>Parked (0)</summary><ul></ul>';
inbox.querySelector('.lane9-foot').before(strip);
const summary = strip.querySelector('summary');
const parkedList = strip.querySelector('ul');

const dialog = document.createElement('dialog');
dialog.id = 'park-dialog';
dialog.setAttribute('aria-labelledby', 'park-title');
dialog.innerHTML = `
  <header class="lane9-head">
    <h2 id="park-title">Park until</h2>
    <form method="dialog"><button class="ghost">Cancel</button></form>
  </header>
  <div class="park-options">
    <p id="park-item"></p>
    <div class="park-presets" role="group" aria-label="Pacific time presets">
      <button class="ghost" type="button" value="today">Later today <span>5 PM Pacific</span></button>
      <button class="ghost" type="button" value="tomorrow">Tomorrow morning <span>8 AM Pacific</span></button>
      <button class="ghost" type="button" value="monday">Next Monday <span>8 AM Pacific</span></button>
    </div>
    <form class="park-custom">
      <label for="park-custom-time">Custom time (your local time)</label>
      <input id="park-custom-time" type="datetime-local" required>
      <button class="ghost">Park until custom time</button>
    </form>
    <p class="park-error" role="status"></p>
  </div>`;
document.body.append(dialog);

const presets = [...dialog.querySelectorAll('.park-presets button')];
const custom = dialog.querySelector('.park-custom');
const customTime = custom.querySelector('input');
const error = dialog.querySelector('.park-error');
let selectedId;
let busy = false;
let loadVersion = 0;
let displayed = '';

function button(label) {
  const el = document.createElement('button');
  el.className = 'ghost';
  el.type = 'button';
  el.textContent = label;
  return el;
}

async function request(action, body) {
  const response = await fetch(`/api/inbox/${action}`, body === undefined ? {} : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || response.statusText);
  return data;
}

async function change(action, body) {
  if (busy) return;
  busy = true;
  error.textContent = '';
  try {
    await request(action, body);
    if (action === 'park') {
      dialog.close();
      list.focus({ preventScroll: true });
    } else {
      summary.focus({ preventScroll: true });
    }
    status.textContent = action === 'park' ? 'Item parked.' : 'Item unparked.';
  } catch (err) {
    (dialog.open ? error : status).textContent = err.message;
  } finally {
    busy = false;
  }
}

for (const preset of presets) preset.onclick = () => change('park', { id: selectedId, until: preset.value });
custom.onsubmit = (event) => {
  event.preventDefault();
  const date = new Date(customTime.value);
  if (!Number.isFinite(+date)) {
    error.textContent = 'Choose a valid date and time.';
    return;
  }
  change('park', { id: selectedId, until: date.toISOString() });
};

function attachButton() {
  const actions = detail.querySelector(':scope > .lane9-actions:last-child');
  const option = document.getElementById(list.getAttribute('aria-activedescendant'));
  if (!option || actions?.tagName !== 'DIV' || actions.querySelector('[data-park-open]')) return;
  const park = button('Park');
  park.dataset.parkOpen = '';
  park.setAttribute('aria-haspopup', 'dialog');
  park.onclick = () => {
    if (busy) return;
    selectedId = option.id.slice('lane9-item-'.length);
    dialog.querySelector('#park-item').textContent = option.querySelector('strong').textContent;
    presets[0].disabled = Number(houseHour.format(Date.now())) >= 17;
    presets[0].autofocus = !presets[0].disabled;
    presets[1].autofocus = presets[0].disabled;
    custom.reset();
    error.textContent = '';
    dialog.showModal();
  };
  actions.append(park);
}

async function refreshStrip() {
  const mine = ++loadVersion;
  if (!inbox.open) {
    strip.open = false;
    strip.hidden = true;
    return;
  }

  try {
    const { parked } = await request('parked');
    if (mine !== loadVersion || !inbox.open) return;
    const signature = JSON.stringify(parked);
    if (signature !== displayed) {
      summary.textContent = `Parked (${parked.length})`;
      if (parkedList.contains(document.activeElement)) summary.focus({ preventScroll: true });
      parkedList.replaceChildren(...parked.map(({ id, until, text }) => {
        const row = document.createElement('li');
        const label = document.createElement('span');
        label.textContent = text ?? id;
        const back = document.createElement('time');
        back.dateTime = until;
        back.textContent = houseTime.format(new Date(until));
        const unpark = button('Unpark');
        unpark.setAttribute('aria-label', `Unpark ${label.textContent}`);
        unpark.onclick = () => change('unpark', { id });
        row.append(label, back, unpark);
        return row;
      }));
      displayed = signature;
    }
    strip.hidden = false;
  } catch (err) {
    if (mine === loadVersion && inbox.open) status.textContent = err.message;
  }
}

// The inbox owns selection and refresh. Attach after it renders and follow the same refreshes.
new MutationObserver(attachButton).observe(detail, { childList: true });
const refresh = new MutationObserver(refreshStrip);
refresh.observe(list, { childList: true });
refresh.observe(inbox, { attributes: true, attributeFilter: ['open'] });
