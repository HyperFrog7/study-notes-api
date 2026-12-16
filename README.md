# study-notes-api

An OpenAI-compatible endpoint for study notes and revision questions. It is a
thin gateway in front of a free chat provider, packaged as a Docker web service
for Render.

Endpoints:

- `GET /health`
- `GET /v1/models`
- `POST /v1/chat/completions` (Bearer `BRIDGE_TOKEN` when that variable is set)

Deploy on Render as a Docker web service with the repository root as context.
