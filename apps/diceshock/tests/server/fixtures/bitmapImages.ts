function decode(base64: string): number[] {
  return Array.from(atob(base64), (character) => character.charCodeAt(0));
}

// Each sample was generated from a 2x2 RGB Pillow image and is decodable.
// They are deliberately complete containers so tests distinguish real images
// from header-only or truncated payloads.
export const completeJpeg = decode(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAB//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJwAmj1//9k=",
);
export const completePng = decode(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR42mMUqbjDwMDAxMDAwMDAAAAQQgFsymdX+wAAAABJRU5ErkJggg==",
);
export const completeWebp = decode(
  "UklGRjwAAABXRUJQVlA4IDAAAAAQAgCdASoCAAIAAUAmJaACdLoB+AH4AAPIAP7tzt/+yr4TI/9Uz/6nCXIMfQoAAAA=",
);
export const completeAlphaPng = decode(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mMUqbjTwMDAwMDEAAUAHO4B7KnU5MgAAAAASUVORK5CYII=",
);
export const completeAlphaWebp = decode(
  "UklGRlwAAABXRUJQVlA4WAoAAAAQAAAAAQAAAQAAQUxQSAUAAAABKGBEBABWUDggMAAAABACAJ0BKgIAAgABQCYloAJ0ugH4AfgAA8gA/u3O3/7KvhMj/1TP/qcJcgx9CgAAAA==",
);

export const completeImageBytes = {
  "image/jpeg": completeJpeg,
  "image/png": completePng,
  "image/webp": completeWebp,
} as const;
