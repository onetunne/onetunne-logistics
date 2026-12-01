/** Етап 6, WP5: спільні типи імпорту рахунків перевізника (без логіки). */
import type { IMPORT_FILE_KINDS } from "~/domain/finance";

export type ImportFileKind = (typeof IMPORT_FILE_KINDS)[number];
