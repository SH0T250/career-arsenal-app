# Demo data

<!-- career-arsenal-demo-seed -->

This folder is a fictional job search. The companies, roles, and people are made up.
Nothing here is a real application, and nothing here should be treated as a lead.

The files follow the engine data contract so tests, and later screens, can read them.

To point the engine at this folder, run the commands from the `engine` directory.
A relative `CAREER_OPS_ROOT` is resolved from that directory:

```bash
cd engine
npm install --ignore-scripts
CAREER_OPS_ROOT=../demo node stats.mjs
```

Do not put a real CV, a real tracker, or a real `.env` in this folder.
Those belong in a private directory that git ignores.
