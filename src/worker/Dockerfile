FROM python:3.12-slim

ARG TARGETARCH
ARG TORCH_VERSION=2.5.1
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_NO_COMPILE=1 \
    HF_HOME=/home/app/.cache/huggingface

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

COPY pyproject.toml /app/pyproject.toml
COPY constraints.txt /app/constraints.txt
COPY spotforge_worker /app/spotforge_worker

RUN python -m pip install --upgrade pip setuptools wheel && \
    ARCH="${TARGETARCH:-$(uname -m)}" && \
    if [ "$ARCH" = "arm64" ] || [ "$ARCH" = "aarch64" ]; then \
      pip install -c constraints.txt "torch==$TORCH_VERSION"; \
    else \
      pip install -c constraints.txt --extra-index-url https://download.pytorch.org/whl/cpu "torch==$TORCH_VERSION"; \
    fi && \
    pip install -c constraints.txt .

RUN useradd -m -u 10001 app && mkdir -p "$HF_HOME" && chown -R app:app /app /home/app
USER app

ENTRYPOINT ["python", "-m", "spotforge_worker"]
