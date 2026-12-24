/**
 * Our changes to omp's gateway command. omp's own files only call into this
 * directory (`mods.<name>(…)`), one line per call. Nothing here may import a
 * file that calls a mod, except for its types.
 */
export * from "./openai-models";
