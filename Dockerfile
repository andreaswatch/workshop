FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    ripgrep \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir --prefer-binary -r /app/requirements.txt

COPY . /app

ENV PYTHONUNBUFFERED=1 \
    WORKSHOP_DATA_DIR=/workspace/data

EXPOSE 8090

CMD ["python3", "scripts/web_ui.py", "--host", "0.0.0.0", "--port", "8090", "--data-dir", "/workspace/data"]
