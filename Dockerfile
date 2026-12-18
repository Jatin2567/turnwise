FROM node:22-bookworm-slim AS ui
WORKDIR /ui
ENV NEXT_TELEMETRY_DISABLED=1
COPY web/package.json ./
RUN npm install --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM python:3.12-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY api ./api
COPY --from=ui /ui/out ./web/out
RUN useradd --create-home appuser && chown appuser /app
USER appuser
CMD ["sh","-c","exec uvicorn api.main:app --host 0.0.0.0 --port ${PORT:-8000} --ws-max-size 16384 --no-access-log"]
