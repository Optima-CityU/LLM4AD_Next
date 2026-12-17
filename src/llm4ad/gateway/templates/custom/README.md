# LLM4AD custom evaluator workspace

This optional workspace contains an editable evaluator, a small candidate and
the Docker configuration for running the same gateway SDK.

- `evaluator.py`: evaluation logic and scoring.
- `runner.py`: the local candidate runner.
- `candidate/solution.py`: the initial candidate.
- `requirements.txt`: additional evaluator dependencies.
- `.env`: platform URL, authorized user IDs and Docker settings.
- `compose.yaml`: gateway container with the local dashboard enabled.

## Check the evaluator

```bash
llm4ad evaluator-gateway check --evaluator ./evaluator.py:Evaluator --candidate ./candidate
```

The starter compares `solve(x)` with `x²` on five fixed inputs. Replace its
evaluation logic and candidate with your own task.

## Start through the shared Docker CLI

```bash
llm4ad evaluator-gateway start --evaluator ./evaluator.py:Evaluator --docker \
  --name local-evaluator --allow-user YOUR_USER_UUID --state-dir ./gateway-state
```

To maintain the generated Compose project directly, fill `.env`, create a local
state directory and start it:

```bash
mkdir -p state
docker compose up -d --build
```

The dashboard defaults to `http://127.0.0.1:8768`. Supply your platform user UUID
in `LLM4AD_ALLOWED_USER_IDS` or in the shared CLI's `--allow-user` option.

## Load a built-in example

```bash
llm4ad evaluator-gateway init ./filament-example --adapter filament
```

The selected example exports its own README, sources and deployment recipe.
Filament also includes `task/config.yaml` and the original shader in
`task/algorithm/`. See the exported README for device setup and evaluation rules.
