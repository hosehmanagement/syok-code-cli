// The version shown by `syok --version`. Read from package.json when the program is built, so the one-file program carries it.
import { version } from "../package.json";
export const VERSION: string = version;
