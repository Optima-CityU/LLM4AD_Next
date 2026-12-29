# AutoDesign analysis image

The backend mounts its own Python SDK and the selected snapshot for each
disposable job. By default it uses the locally installed task runner. Build the
optional image on the Docker host to provide the full data-science stack.

```sh
docker build -t llm4ad-analysis:py312 docker/analysis-runner
```

Set `AUTODESIGN_ANALYSIS_IMAGE=llm4ad-analysis:py312` in the backend environment
and restart that service. Each host must have the image locally. Use a trusted
image without embedded credentials or declared volumes. The deployed image ID,
SDK and execution policy contribute to the cache identity.

The service starts the job offline as UID 65534. Only the requested, sanitized
data and a temporary copy of the SDK and script are mounted read-only. The
working directory is `/analysis/output`. Use simple ASCII names there, for
example `scores.csv` or `chart.png`. The collector accepts at most 12 files
with lower-case csv, json, txt, md or png extensions, up to 2 MiB each and
6 MiB total. It sends the result through one bounded private file. All temporary
files and the container are removed after the job.

The opt-in Docker regression uses `AUTODESIGN_ANALYSIS_TEST_IMAGE`. For a
containerized test worker, set `AUTODESIGN_ANALYSIS_TEST_ROOT` to a scratch
directory reachable by its Docker host through the configured project bind.
