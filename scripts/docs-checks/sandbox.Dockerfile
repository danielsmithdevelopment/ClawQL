# Throwaway image for scripts/docs-checks/check-commands.mjs.
# The build context is the built checkout. The .dockerignore beside this file keeps
# credentials and git data out, and containers from this image run with no network.
FROM alpine/helm:3.17.0@sha256:93aaa4b514d91720861dd6c9af51359013b178963a47ab421b7fa648ccc7de80 AS helm

FROM node:25-bookworm-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370
RUN apt-get update -qq \
  && apt-get install -y -qq --no-install-recommends curl git jq make procps python3 ripgrep \
  && rm -rf /var/lib/apt/lists/*
COPY --from=helm /usr/bin/helm /usr/local/bin/helm
COPY --chown=node:node . /work/ClawQL
# A reader gets these from npm. Linking the checkout tests the code this page ships with.
RUN cd /work/ClawQL \
  && npm install --global --silent --install-links=false . ./packages/clawql-inference ./packages/clawql-release ./packages/mcp-api-adapter \
  && chown node:node /work
USER node
ENV HOME=/home/node
WORKDIR /work/ClawQL
RUN git init --quiet --initial-branch main \
  && git add --all \
  && git -c user.name=docs -c user.email=docs@example.com commit --quiet -m "checkout"
ENTRYPOINT ["bash", "/work/ClawQL/scripts/docs-checks/sandbox-session.sh"]
