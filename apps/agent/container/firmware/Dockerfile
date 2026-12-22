# Образ збирача прошивки диктофона (vichnyi-myzuka/recorder, ESP32-S3, Rust no_std, Xtensa). Окремий від образу сесій: тулчейн ESP
# важить ~2,5 ГБ, а збірці потрібні 2 vCPU. Сесія агента сюди не заходить: Durable Object FirmwareBuilder запускає `firmware-build`
# через exec (див. src/infrastructure/firmware). Знімків диска нема, тож новий образ діє з наступного старту збирача.
FROM debian:bookworm-slim

# gcc/cc — для build-скриптів cargo (хост); libopus компілює crate `cc` Xtensa-GCC від espup, тому clang і cmake не потрібні.
# libudev1 потрібен espflash; util-linux дає flock (одна збірка за раз).
RUN apt-get update \
	&& apt-get install -y --no-install-recommends git ca-certificates curl unzip build-essential pkg-config libudev1 util-linux \
	&& rm -rf /var/lib/apt/lists/*

ENV PATH=/root/.cargo/bin:$PATH
# Звичайний stable Rust: тести logic/ і ui/ та підпис (signer/) на хості.
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable \
	&& rm -rf /root/.rustup/downloads /root/.rustup/tmp

# Тулчейн ESP (Xtensa Rust, GCC, LLVM) через espup; він же пише /root/export-esp.sh, який підключають скрипти прошивки.
# Версії такі ж, як у власника (rustc +esp 1.97.0.0, espflash 4.7.0).
ARG ESPUP_VERSION=0.19.0
ARG ESP_TOOLCHAIN_VERSION=1.97.0.0
ARG ESPFLASH_VERSION=4.7.0
ARG TARGETARCH
RUN case "$TARGETARCH" in arm64) arch=aarch64 ;; *) arch=x86_64 ;; esac \
	&& curl -fsSL "https://github.com/esp-rs/espup/releases/download/v${ESPUP_VERSION}/espup-${arch}-unknown-linux-gnu" -o /usr/local/bin/espup \
	&& chmod +x /usr/local/bin/espup \
	&& espup install --targets esp32s3 --toolchain-version "${ESP_TOOLCHAIN_VERSION}" --export-file /root/export-esp.sh \
	&& curl -fsSL "https://github.com/esp-rs/espflash/releases/download/v${ESPFLASH_VERSION}/espflash-${arch}-unknown-linux-gnu.zip" -o /tmp/espflash.zip \
	&& unzip -q /tmp/espflash.zip -d /usr/local/bin \
	&& chmod +x /usr/local/bin/espflash \
	&& rm -rf /tmp/espflash.zip /root/.rustup/downloads /root/.rustup/tmp \
	&& espflash --version

COPY firmware-build.sh /usr/local/bin/firmware-build
RUN chmod +x /usr/local/bin/firmware-build && mkdir -p /work

WORKDIR /work
# Нічого не слухає: усе через exec від Durable Object.
CMD ["sleep", "infinity"]
