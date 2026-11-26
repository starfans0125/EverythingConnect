const packageIdPattern = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
export const isPackageId = (id: string): boolean => packageIdPattern.test(id) && !id.endsWith(".");
