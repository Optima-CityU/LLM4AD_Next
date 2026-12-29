# Build this optional data-science image separately from the task environment.
ARG PYTHON_IMAGE=python:3.12-slim-bookworm
FROM ${PYTHON_IMAGE}

COPY requirements.txt /tmp/analysis-requirements.txt
RUN python -m pip install --disable-pip-version-check --no-cache-dir --only-binary=:all: \
    -r /tmp/analysis-requirements.txt && rm /tmp/analysis-requirements.txt

USER 65534:65534
CMD ["python", "--version"]
