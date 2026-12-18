FROM node:24-alpine

# ffmpeg incluye ffprobe para validar pistas de audio/subtítulos reales y unir partes sin recodificar
# mkvtoolnix incluye mkvpropedit para marcar pistas por defecto sin recodificar
# unzip extrae el plugin oficial Tracearr SSE para Jellyfin 12 y archivos ZIP
# libarchive-tools (bsdtar) sirve de respaldo para RAR comprimidos / RAR5
RUN apk add --no-cache \
    ffmpeg \
    font-liberation \
    libarchive-tools \
    mkvtoolnix \
    tzdata \
    unzip

ARG TRACEARR_SSE_VERSION=0.6.1
ARG TRACEARR_SSE_SHA256=75445eb0c3d0b78774884c7c93eef8511e0102590eb26c654fce79fc08cd27d0
RUN mkdir -p /opt/tracearr-sse \
 && node --input-type=commonjs -e "const fs=require('node:fs'),crypto=require('node:crypto');(async()=>{const r=await fetch('https://github.com/Tracearr/Media-Server-SSE/releases/download/v${TRACEARR_SSE_VERSION}/Tracearr.Sse.Jellyfin_${TRACEARR_SSE_VERSION}.zip');if(!r.ok)throw new Error('HTTP '+r.status);const b=Buffer.from(await r.arrayBuffer());const h=crypto.createHash('sha256').update(b).digest('hex');if(h!=='${TRACEARR_SSE_SHA256}')throw new Error('SHA256 mismatch '+h);fs.writeFileSync('/tmp/tracearr-sse.zip',b);})().catch(e=>{console.error(e);process.exit(1);})" \
 && unzip -q /tmp/tracearr-sse.zip -d /opt/tracearr-sse \
 && rm -f /tmp/tracearr-sse.zip

# Practical-RIFE 4.25 FP16 (MIT License) para interpolación neuronal WebGPU en cliente PC (SebiMejora)
ARG RIFE_MODEL_URL=https://huggingface.co/fastforks/rife-4-25-fp16/resolve/main/rife-4.25-fp16.safetensors
ARG RIFE_MODEL_SHA256=ddd3b21e0bb3ee985d7bb70a43c34e615cabf7d62111e84eabc60ace4761ce2a
RUN mkdir -p /opt/sebimejora \
 && node --input-type=commonjs -e "const fs=require('node:fs'),crypto=require('node:crypto');(async()=>{const r=await fetch('${RIFE_MODEL_URL}');if(!r.ok)throw new Error('HTTP '+r.status);const b=Buffer.from(await r.arrayBuffer());const h=crypto.createHash('sha256').update(b).digest('hex');if(h!=='${RIFE_MODEL_SHA256}')throw new Error('SHA256 mismatch '+h);fs.writeFileSync('/opt/sebimejora/rife-4.25-fp16.safetensors',b);})().catch(e=>{console.error(e);process.exit(1);})"

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src ./src
COPY jellyfin-web ./jellyfin-web
COPY docker ./docker

ENV NODE_ENV=production \
    SEBITV_PORT=8099 \
    DATA_DIR=/config \
    MEDIA_ROOT=/data/media \
    DOWNLOADS_ROOT=/data/downloads

EXPOSE 8099

CMD ["node", "src/server.js"]
