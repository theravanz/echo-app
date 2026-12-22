// Заглушка sonner для Node-тестов.
export const toasts = {
  errors: [],
  successes: [],
  infos: [],
};

export function resetToasts() {
  toasts.errors.length = 0;
  toasts.successes.length = 0;
  toasts.infos.length = 0;
}

export const toast = {
  error(message, ...rest) {
    toasts.errors.push({ message, rest });
  },
  success(message, ...rest) {
    toasts.successes.push({ message, rest });
  },
  info(message, ...rest) {
    toasts.infos.push({ message, rest });
  },
};
