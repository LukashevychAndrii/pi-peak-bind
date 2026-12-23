export class PeakBindConfigError extends Error {
    issues: string[];

    constructor(issues: string[] | string) {
        const list = Array.isArray(issues) ? issues : [issues];
        super(`peak-bind config error:\n- ${list.join("\n- ")}`);
        this.name = "PeakBindConfigError";
        this.issues = list;
    }
}
