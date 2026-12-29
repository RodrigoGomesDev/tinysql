import countries from '../data/countries.csv?raw'
import movies from '../data/movies.csv?raw'
import ratings from '../data/ratings.csv?raw'

export const SAMPLE_FILES: { fileName: string; text: string }[] = [
  { fileName: 'movies.csv', text: movies },
  { fileName: 'ratings.csv', text: ratings },
  { fileName: 'countries.csv', text: countries },
]

export interface ExampleQuery {
  title: string
  description: string
  sql: string
}

export const EXAMPLES: ExampleQuery[] = [
  {
    title: 'Top rated movies',
    description: 'Hash join, GROUP BY, HAVING, ORDER BY',
    sql: `SELECT m.title,
       m.genre,
       ROUND(AVG(r.score), 2) AS avg_score,
       COUNT(*) AS votes
FROM movies m
JOIN ratings r ON r.movie_id = m.id
WHERE m.year >= 2000
GROUP BY m.title, m.genre
HAVING COUNT(*) >= 3
ORDER BY avg_score DESC, votes DESC
LIMIT 10;`,
  },
  {
    title: 'Movies by continent',
    description: 'Three-way join with predicate pushdown',
    sql: `SELECT c.continent,
       COUNT(DISTINCT m.id) AS movies,
       ROUND(AVG(r.score), 2) AS avg_score
FROM movies m
JOIN countries c ON c.code = m.country_code
JOIN ratings r ON r.movie_id = m.id
WHERE c.population_millions > 10
GROUP BY c.continent
ORDER BY movies DESC;`,
  },
  {
    title: 'Never rated',
    description: 'LEFT JOIN anti-join with IS NULL',
    sql: `SELECT m.title, m.year, m.genre
FROM movies m
LEFT JOIN ratings r ON r.movie_id = m.id
WHERE r.movie_id IS NULL
ORDER BY m.year DESC;`,
  },
  {
    title: 'Runtime buckets',
    description: 'CASE WHEN inside GROUP BY',
    sql: `SELECT CASE
         WHEN runtime_min < 100 THEN 'short'
         WHEN runtime_min < 140 THEN 'medium'
         ELSE 'long'
       END AS length,
       COUNT(*) AS movies,
       ROUND(AVG(budget_musd), 1) AS avg_budget,
       SUM(CASE WHEN streaming THEN 1 ELSE 0 END) AS on_streaming
FROM movies
GROUP BY length
ORDER BY movies DESC;`,
  },
  {
    title: 'Text functions',
    description: 'LIKE, UPPER, SUBSTR, LENGTH, COALESCE',
    sql: `SELECT UPPER(title) AS title,
       SUBSTR(release_date, 1, 7) AS released,
       LENGTH(title) AS chars,
       COALESCE(country_code, '??') AS country
FROM movies
WHERE title LIKE '%Night%' OR title ILIKE 'the silent%'
ORDER BY released;`,
  },
  {
    title: 'Constant folding',
    description: 'Watch 60 * 2 and 1 = 1 disappear in the plan',
    sql: `SELECT title, runtime_min, genre
FROM movies
WHERE runtime_min > 60 * 2
  AND 1 = 1
  AND genre IN ('Drama', 'Thriller')
  AND year BETWEEN 1990 AND 2010
ORDER BY runtime_min DESC
LIMIT 15;`,
  },
  {
    title: 'Where the rows go',
    description: 'EXPLAIN ANALYZE: row counts for every operator',
    sql: `EXPLAIN ANALYZE
SELECT m.title, COUNT(*) AS votes
FROM movies m
JOIN ratings r ON r.movie_id = m.id
WHERE m.year >= 2000
GROUP BY m.title
ORDER BY votes DESC
LIMIT 5;`,
  },
  {
    title: 'Best of each genre',
    description: 'CTE and a correlated subquery',
    sql: `WITH scored AS (
  SELECT movie_id, AVG(score) AS score, COUNT(*) AS votes
  FROM ratings
  GROUP BY movie_id
)
SELECT m.genre, m.title, ROUND(s.score, 2) AS avg_score, s.votes
FROM movies m
JOIN scored s ON s.movie_id = m.id
WHERE s.votes >= 3
  AND s.score = (SELECT MAX(b.score)
                 FROM movies g
                 JOIN scored b ON b.movie_id = g.id
                 WHERE g.genre = m.genre AND b.votes >= 3)
ORDER BY avg_score DESC, m.genre;`,
  },
  {
    title: 'Nothing on streaming',
    description: 'NOT EXISTS answered from a hash index',
    sql: `SELECT c.name,
       c.continent,
       (SELECT COUNT(*) FROM movies m WHERE m.country_code = c.code) AS movies
FROM countries c
WHERE NOT EXISTS (SELECT 1
                  FROM movies m
                  WHERE m.country_code = c.code AND m.streaming)
ORDER BY movies DESC, c.name;`,
  },
  {
    title: 'Busiest raters',
    description: 'DISTINCT counts and MIN / MAX over dates',
    sql: `SELECT user_id,
       COUNT(*) AS ratings,
       COUNT(DISTINCT movie_id) AS movies,
       MIN(rated_at) AS first_rating,
       MAX(rated_at) AS last_rating
FROM ratings
GROUP BY user_id
ORDER BY ratings DESC, user_id
LIMIT 10;`,
  },
]
