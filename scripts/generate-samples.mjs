// Regenerates the synthetic sample datasets in src/data. Deterministic: same seed, same files.
// Usage: node scripts/generate-samples.mjs
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'data')

let seed = 20261215
function random() {
  seed = (seed * 1664525 + 1013904223) % 4294967296
  return seed / 4294967296
}
const pick = (list) => list[Math.floor(random() * list.length)]
const int = (min, max) => min + Math.floor(random() * (max - min + 1))

function csvField(value) {
  if (value === null || value === undefined) return ''
  const text = String(value)
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}
function toCsv(header, rows) {
  return [header.join(','), ...rows.map((r) => r.map(csvField).join(','))].join('\n') + '\n'
}

const countries = [
  ['BR', 'Brazil', 'South America', 216.4],
  ['AR', 'Argentina', 'South America', 46.7],
  ['CL', 'Chile', 'South America', 19.6],
  ['CO', 'Colombia', 'South America', 52.1],
  ['MX', 'Mexico', 'North America', 128.5],
  ['US', 'United States', 'North America', 334.9],
  ['CA', 'Canada', 'North America', 40.1],
  ['GB', 'United Kingdom', 'Europe', 68.3],
  ['FR', 'France', 'Europe', 68.2],
  ['DE', 'Germany', 'Europe', 84.5],
  ['ES', 'Spain', 'Europe', 48.3],
  ['IT', 'Italy', 'Europe', 58.9],
  ['PT', 'Portugal', 'Europe', 10.5],
  ['SE', 'Sweden', 'Europe', 10.6],
  ['PL', 'Poland', 'Europe', 36.7],
  ['NG', 'Nigeria', 'Africa', 223.8],
  ['ZA', 'South Africa', 'Africa', 60.4],
  ['EG', 'Egypt', 'Africa', 112.7],
  ['KE', 'Kenya', 'Africa', 55.1],
  ['IN', 'India', 'Asia', 1428.6],
  ['JP', 'Japan', 'Asia', 123.3],
  ['KR', 'South Korea', 'Asia', 51.7],
  ['CN', 'China', 'Asia', 1409.7],
  ['TH', 'Thailand', 'Asia', 71.8],
  ['ID', 'Indonesia', 'Asia', 277.5],
  ['IR', 'Iran', 'Asia', 89.2],
  ['TR', 'Turkey', 'Asia', 85.3],
  ['AU', 'Australia', 'Oceania', 26.6],
  ['NZ', 'New Zealand', 'Oceania', 5.2],
  ['IS', 'Iceland', 'Europe', null],
]

const adjectives = ['Silent', 'Crimson', 'Hidden', 'Electric', 'Broken', 'Golden', 'Last', 'Distant', 'Paper', 'Midnight', 'Northern', 'Quiet', 'Burning', 'Glass', 'Wild', 'Hollow', 'Velvet', 'Iron', 'Lost', 'Bright']
const nouns = ['River', 'Harbor', 'Orchard', 'Signal', 'Lantern', 'Garden', 'Engine', 'Mirror', 'Coast', 'Winter', 'Atlas', 'Tide', 'Kingdom', 'Frontier', 'Station', 'Echo', 'Horizon', 'Night', 'Archive', 'Summer']
const templates = [
  (a, n) => `The ${a} ${n}`,
  (a, n) => `${a} ${n}`,
  (a, n) => `${n} of the ${a} Sun`,
  (a, n) => `A ${n}, ${a}`,
  (a, n) => `"${a}" ${n}`,
  (a, n) => `${n}s`,
]
const genres = ['Drama', 'Comedy', 'Thriller', 'Sci-Fi', 'Documentary', 'Animation', 'Horror', 'Romance']
const firstNames = ['Ana', 'Bruno', 'Camila', 'Diego', 'Elena', 'Felipe', 'Grace', 'Hiro', 'Ines', 'Jonas', 'Kemi', 'Lucas', 'Mara', 'Nikolai', 'Olga', 'Priya', 'Rafael', 'Sofia', 'Tomas', 'Yuki']
const lastNames = ['Almeida', 'Becker', 'Costa', 'Dubois', 'Eriksen', 'Ferreira', 'Garcia', 'Haddad', 'Ito', 'Kowalski', 'Lima', 'Moreau', 'Nakamura', 'Okafor', 'Petrov', 'Rossi', 'Santos', 'Tanaka', 'Varga', 'Weber']
const directors = Array.from({ length: 36 }, () => `${pick(firstNames)} ${pick(lastNames)}`)

const usedTitles = new Set()
const movies = []
for (let id = 1; movies.length < 160; id++) {
  let title
  do title = pick(templates)(pick(adjectives), pick(nouns))
  while (usedTitles.has(title))
  usedTitles.add(title)
  const year = int(1978, 2025)
  const month = String(int(1, 12)).padStart(2, '0')
  const day = String(int(1, 28)).padStart(2, '0')
  const genre = pick(genres)
  const runtime = genre === 'Animation' ? int(72, 110) : genre === 'Documentary' ? int(65, 125) : int(84, 172)
  const budget = random() < 0.12 ? null : Math.round((genre === 'Sci-Fi' ? 40 + random() * 160 : 1 + random() * 60) * 10) / 10
  const country = random() < 0.04 ? null : pick(countries)[0]
  movies.push([id, title, year, `${year}-${month}-${day}`, genre, pick(directors), country, runtime, budget, random() < 0.3])
}

const ratings = []
for (const movie of movies) {
  // A handful of movies have no ratings at all, which makes LEFT JOIN examples interesting.
  if (random() < 0.08) continue
  const quality = 2 + random() * 2.6
  const count = int(1, 6)
  const users = new Set()
  for (let i = 0; i < count; i++) {
    let user
    do user = int(1, 60)
    while (users.has(user))
    users.add(user)
    const score = Math.min(5, Math.max(0.5, Math.round((quality + (random() - 0.5) * 2) * 2) / 2))
    const ratedYear = Math.max(movie[2], 2015) + int(0, 2)
    const ratedAt = `${Math.min(ratedYear, 2026)}-${String(int(1, 12)).padStart(2, '0')}-${String(int(1, 28)).padStart(2, '0')}`
    ratings.push([movie[0], user, score, ratedAt])
  }
}

writeFileSync(join(outDir, 'countries.csv'), toCsv(['code', 'name', 'continent', 'population_millions'], countries))
writeFileSync(
  join(outDir, 'movies.csv'),
  toCsv(['id', 'title', 'year', 'release_date', 'genre', 'director', 'country_code', 'runtime_min', 'budget_musd', 'streaming'], movies),
)
writeFileSync(join(outDir, 'ratings.csv'), toCsv(['movie_id', 'user_id', 'score', 'rated_at'], ratings))
console.log(`movies: ${movies.length}, ratings: ${ratings.length}, countries: ${countries.length}`)
