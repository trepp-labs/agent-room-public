// The sky is a word on the house. The flood line stays a line. Neither is a banner.
// Painting once. This does not schedule a read.

const SKY = new Set(['sun', 'cloud', 'rain', 'fog', 'overcast', 'clearing', 'gray']);

const WORD = {
  sun: 'Sun',
  cloud: 'Cloud',
  rain: 'Rain',
  fog: 'Fog',
  overcast: 'Overcast',
  clearing: 'Clearing',
  gray: 'Gray',
};

function setHidden(node, hidden) {
  node.hidden = hidden;
  if (hidden) node.setAttribute('hidden', '');
  else node.removeAttribute('hidden');
}

export function paintHouseWeather(root, weather) {
  const house = root?.getElementById?.('house') ?? root?.querySelector?.('#house') ?? null;
  if (!house) return null;
  const sky = SKY.has(weather?.sky) ? weather.sky : 'sun';
  const text = SKY.has(weather?.sky) && typeof weather?.word === 'string' && weather.word
    ? weather.word
    : WORD[sky];
  house.setAttribute('data-sky', sky);
  if (house.dataset) house.dataset.sky = sky;
  const name = house.querySelector('#house-weather');
  const flood = house.querySelector('#house-flood');
  if (name) {
    setHidden(name, false);
    name.textContent = text;
    name.setAttribute('data-sky', sky);
    name.classList.remove('fade-banner');
  }
  if (flood) {
    const line = typeof weather?.flood === 'string' ? weather.flood : '';
    setHidden(flood, !line);
    flood.textContent = line;
    flood.classList.remove('fade-banner');
  }
  return { sky, word: text, flood: typeof weather?.flood === 'string' && weather.flood ? weather.flood : null };
}

// The house open path calls this with the reading it already received.
export function mountHouseWeather(root, weather) {
  return paintHouseWeather(root, weather);
}
