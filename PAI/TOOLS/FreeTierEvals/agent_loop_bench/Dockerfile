# Sandbox for agent_loop_bench: the agent under test gets a shell here, never on the host.
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends curl unzip git ca-certificates python3 \
    && rm -rf /var/lib/apt/lists/*
# uid 1000 so files the agent writes into mounted dirs stay owned by the host user
RUN userdel -r ubuntu && useradd -m -u 1000 -s /bin/bash agent
USER agent
ENV BUN_INSTALL=/home/agent/.bun PATH=/home/agent/.bun/bin:$PATH
RUN curl -fsSL https://bun.sh/install | bash -s "bun-v1.3.13"
ARG QWEN_CODE_VERSION=0.25.1
RUN bun add -g @qwen-code/qwen-code@${QWEN_CODE_VERSION} && ls /home/agent/.bun/bin
WORKDIR /work
