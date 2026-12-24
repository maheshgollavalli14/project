# CODEBREAK

A college programming contest in three rounds, for individual participants.

| Round | Time | What participants do |
|---|---|---|
| 1. Jumbled Code & Debugging | 45 min | Rebuild shuffled code and find real bugs (Python) |
| 2. Optimization | 60 min | Make slow but correct programs fast enough (Python, C, C++, Java) |
| 3. Grand Finale | 90 min | Solve three hard problems. Only the top N from Rounds 1 + 2 enter |

## Run it for the event (Docker)

You need one computer or cloud server with Docker, 4 or more CPU cores and 8 GB of memory.

1. Copy `.env.example` to `.env` and fill in every value.
2. Prepare the database. This creates the tables, the admin account, the rounds and the questions:
   ```bash
   docker compose run --rm setup
   ```
3. Start everything:
   ```bash
   docker compose up -d --build
   ```
4. Open `http://<server address>` and sign in with `ADMIN_EMAIL` and `ADMIN_PASSWORD`.

Set `CLIENT_URL` to the exact address participants type, for example `http://192.168.1.20`.
Everything, including the code editor, is served from this one server, so participants need no internet access.
Fullscreen checks and cookies work over plain `http` on a lab network; use `https` on the internet.

### Already have a database from an earlier version?

Back it up, then run step 2 again. `setup` keeps participants, submissions and your own questions. It

- adds the one new database column,
- corrects the built-in questions and hides the old samples that were already solved,
- replaces the admin password and signs the old admin sessions out,
- switches off the demo accounts whose passwords were published in the old README.

Without Docker: set `DATABASE_URL`, `DIRECT_URL`, `JWT_SECRET`, `ADMIN_EMAIL` and `ADMIN_PASSWORD`, then run
`npx prisma db push`, `npm run build` and `npm run setup` inside `server/`.

## On the day

- **Rehearse first** with 20 to 30 people on the real lab PCs and Wi-Fi.
- **Start a round** from the admin dashboard. The server's clock decides when it ends.
- **When a round ends**, saved work that was not submitted is graded automatically.
- **Someone locked out by accident?** Participants > *Unlock Round*. It works while the round is running, so extend the
  round first if it has ended. Their code stays and their warnings go back to zero.
- **Cheating?** Participants > *Disqualify*. It can be undone with *Reinstate*.
- **Qualification** adds Round 1 and Round 2. It warns you if answers are still being graded.
- **Freeze** the leaderboard in Settings. The public then sees the standings from that moment; admins still see live scores.
- **Entry fees** are not taken online. Collect them at the desk.

## How participant code is contained

Each program runs under its own throwaway Linux user with limits on time, memory, processes and file size. It cannot read
the server's secrets, the question bank or anyone else's files, and everything it started is killed afterwards. With
Docker Compose it also runs in a separate container with no internet and no route to the database.

This needs Linux and the provided Docker images. In production, a server that cannot isolate code refuses to run it. On a
Windows or macOS laptop in development, code runs **without** isolation: never run a real event that way.

## Development without Docker

Needs Node.js 20+, PostgreSQL and Python 3 (plus a JDK and gcc/g++ for the other languages).

```bash
npm run install:all
# put DATABASE_URL, DIRECT_URL and JWT_SECRET in server/.env (see .env.example)
cd server
npx prisma db push
npm run prisma:seed   # ERASES the local database and adds demo accounts; it prints their passwords
npm run dev           # API on http://localhost:5000
cd ../client && npm run dev   # website on http://localhost:5173
```

## Tests

`npm --prefix server test` needs the seeded development database.

- `tests/question_quality.test.ts` checks that no starter code already solves its question, and that a separately written
  correct solution gets full marks. Add a solution there whenever you add a built-in question.
- `tests/event_readiness.test.ts` covers qualification, end-of-round grading, freezing, unlocking and isolation.

If you add questions in the admin panel, have two people solve each one before the event.
