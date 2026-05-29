# animus-subject-alertmanager

Prometheus Alertmanager alert subject backend for Animus.

## Install

```bash
animus plugin install launchapp-dev/animus-subject-alertmanager --signature-policy strict
```

## Configuration

Required environment:

- `ALERTMANAGER_BASE_URL`, for example `http://localhost:9093`

Optional environment:

- `ALERTMANAGER_TOKEN` sends bearer auth.
- `ALERTMANAGER_USERNAME` and `ALERTMANAGER_PASSWORD` send basic auth.
- `ALERTMANAGER_FILTER` adds comma-separated matcher filters to list calls.
- `ALERTMANAGER_RECEIVER` filters alerts by receiver regex.
- `ALERTMANAGER_CREATED_BY` defaults to `animus`.
- `ALERTMANAGER_SILENCE_MINUTES` defaults to `60`.

## Subject Kind

This plugin serves `alertmanager.alert` subjects. Subject ids are shaped as:

```text
alertmanager.alert:4a7067f1c2f61d7a
```

The plugin lists Alertmanager alerts, posts synthetic alerts, resolves alerts by
re-sending them with an elapsed `endsAt`, and creates silences when an alert is
patched or dispatched to `blocked`. Raw labels, annotations, receivers, status,
and silence references are preserved in `custom`.
