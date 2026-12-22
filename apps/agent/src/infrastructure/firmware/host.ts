// Адреса збирача прошивки, яку бачить контейнер сесій (команда recorder-build); у DNS її нема, запити до неї Computer перехоплює
// у FirmwareBuild. Окремий файл без cloudflare:workers, щоб Computer не тягнув його в тести.
export const FIRMWARE_HOST = "firmware.build";
