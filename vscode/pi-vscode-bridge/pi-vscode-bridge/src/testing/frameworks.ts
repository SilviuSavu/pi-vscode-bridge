import * as vscode from "vscode";

export type StructuredTestingFamily = "generic" | "pytest" | "jest" | "vitest";
export type StructuredTestingConfiguredFamily = "auto" | StructuredTestingFamily;

export interface StructuredTestingDetection {
    family: StructuredTestingFamily;
    label: string;
    confidence: number;
    reasons: string[];
    recommendedExtensions: string[];
}

export interface TestingFamilySpec {
    family: StructuredTestingFamily;
    label: string;
    include: string[];
    exclude: string[];
    runCommand: string;
    runArgs: string[];
    cwd: string;
    recommendedExtensions: string[];
}

export const GENERIC_INCLUDE = [
    "**/*.{test,spec}.{js,jsx,ts,tsx}",
    "**/test_*.py",
    "**/*_test.py",
];

export const GENERIC_EXCLUDE = [
    "**/node_modules/**",
    "**/.git/**",
    "**/dist/**",
    "**/build/**",
    "**/.venv/**",
    "**/venv/**",
];

export const FAMILY_SPECS: Record<StructuredTestingFamily, TestingFamilySpec> = {
    generic: {
        family: "generic",
        label: "Generic",
        include: [...GENERIC_INCLUDE],
        exclude: [...GENERIC_EXCLUDE],
        runCommand: "",
        runArgs: [],
        cwd: "${workspaceFolder}",
        recommendedExtensions: [],
    },
    pytest: {
        family: "pytest",
        label: "Pytest",
        include: ["**/test_*.py", "**/*_test.py"],
        exclude: [...GENERIC_EXCLUDE],
        runCommand: "pytest",
        runArgs: ["-q", "${relativeFile}"],
        cwd: "${workspaceFolder}",
        recommendedExtensions: ["ms-python.python", "ms-python.debugpy"],
    },
    jest: {
        family: "jest",
        label: "Jest",
        include: ["**/*.{test,spec}.{js,jsx,ts,tsx,mjs,cjs}", "**/__tests__/**/*.{js,jsx,ts,tsx,mjs,cjs}"],
        exclude: [...GENERIC_EXCLUDE],
        runCommand: "npx",
        runArgs: ["jest", "--runInBand", "--runTestsByPath", "${relativeFile}"],
        cwd: "${workspaceFolder}",
        recommendedExtensions: ["Orta.vscode-jest"],
    },
    vitest: {
        family: "vitest",
        label: "Vitest",
        include: ["**/*.{test,spec}.{js,jsx,ts,tsx,mjs,cjs}", "**/__tests__/**/*.{js,jsx,ts,tsx,mjs,cjs}"],
        exclude: [...GENERIC_EXCLUDE],
        runCommand: "npx",
        runArgs: ["vitest", "run", "${relativeFile}"],
        cwd: "${workspaceFolder}",
        recommendedExtensions: ["vitest.explorer"],
    },
};

export function familyLabel(family: StructuredTestingFamily): string {
    return FAMILY_SPECS[family].label;
}

export function familySpec(family: StructuredTestingFamily): TestingFamilySpec {
    return FAMILY_SPECS[family];
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((value, index) => value === b[index]);
}

async function findAny(patterns: string[], exclude: string[], maxResults = 20): Promise<vscode.Uri[]> {
    const excludeGlob = exclude.length === 0 ? undefined : exclude.length === 1 ? exclude[0] : `{${exclude.join(",")}}`;
    const results = new Map<string, vscode.Uri>();
    for (const pattern of patterns) {
        const matches = await vscode.workspace.findFiles(pattern, excludeGlob, maxResults);
        for (const match of matches) {
            results.set(match.toString(), match);
            if (results.size >= maxResults) {
                return [...results.values()];
            }
        }
    }
    return [...results.values()];
}

async function readUris(uris: vscode.Uri[]): Promise<string[]> {
    const contents: string[] = [];
    for (const uri of uris) {
        try {
            const bytes = await vscode.workspace.fs.readFile(uri);
            contents.push(Buffer.from(bytes).toString("utf8"));
        } catch {
            // ignore unreadable files
        }
    }
    return contents;
}

async function collectPackageJsonDependencies(exclude: string[]): Promise<Set<string>> {
    const packageUris = await findAny(["**/package.json"], exclude, 20);
    const dependencies = new Set<string>();
    for (const uri of packageUris) {
        try {
            const bytes = await vscode.workspace.fs.readFile(uri);
            const parsed = JSON.parse(Buffer.from(bytes).toString("utf8")) as Record<string, unknown>;
            for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const) {
                const record = parsed[field];
                if (!record || typeof record !== "object" || Array.isArray(record)) continue;
                for (const dependency of Object.keys(record)) dependencies.add(dependency);
            }
        } catch {
            // ignore malformed package.json files
        }
    }
    return dependencies;
}

export async function detectTestingFamilies(exclude: string[] = GENERIC_EXCLUDE): Promise<StructuredTestingDetection[]> {
    const detections: StructuredTestingDetection[] = [];
    const packageDependencies = await collectPackageJsonDependencies(exclude);

    const pytestReasons: string[] = [];
    let pytestConfidence = 0;
    const pytestConfigFiles = await findAny(["**/pytest.ini", "**/conftest.py"], exclude, 5);
    if (pytestConfigFiles.some((uri) => uri.path.endsWith("pytest.ini"))) {
        pytestReasons.push("found pytest.ini");
        pytestConfidence += 5;
    }
    if (pytestConfigFiles.some((uri) => uri.path.endsWith("conftest.py"))) {
        pytestReasons.push("found conftest.py");
        pytestConfidence += 4;
    }
    const pyprojectContents = await readUris(await findAny(["**/pyproject.toml", "**/tox.ini", "**/requirements*.txt"], exclude, 10));
    if (pyprojectContents.some((content) => /\bpytest\b/i.test(content) || /\[tool\.pytest\.ini_options\]/.test(content))) {
        pytestReasons.push("found pytest references in Python project files");
        pytestConfidence += 4;
    }
    const pythonTests = await findAny(FAMILY_SPECS.pytest.include, exclude, 3);
    if (pythonTests.length > 0) {
        pytestReasons.push("found Python test file patterns");
        pytestConfidence += 1;
    }
    if (pytestConfidence > 0) {
        detections.push({
            family: "pytest",
            label: familyLabel("pytest"),
            confidence: pytestConfidence,
            reasons: pytestReasons,
            recommendedExtensions: [...FAMILY_SPECS.pytest.recommendedExtensions],
        });
    }

    const jestReasons: string[] = [];
    let jestConfidence = 0;
    if (["jest", "ts-jest", "babel-jest", "jest-environment-jsdom"].some((dependency) => packageDependencies.has(dependency))) {
        jestReasons.push("found Jest dependencies in package.json");
        jestConfidence += 5;
    }
    const jestConfigFiles = await findAny(["**/jest.config.{js,ts,cjs,mjs,json}", "**/jest.setup.{js,ts,cjs,mjs}"], exclude, 5);
    if (jestConfigFiles.length > 0) {
        jestReasons.push("found Jest config files");
        jestConfidence += 4;
    }
    const jsTests = await findAny(FAMILY_SPECS.jest.include, exclude, 3);
    if (jsTests.length > 0) {
        jestReasons.push("found JavaScript/TypeScript test file patterns");
        jestConfidence += 1;
    }
    if (jestConfidence > 0) {
        detections.push({
            family: "jest",
            label: familyLabel("jest"),
            confidence: jestConfidence,
            reasons: jestReasons,
            recommendedExtensions: [...FAMILY_SPECS.jest.recommendedExtensions],
        });
    }

    const vitestReasons: string[] = [];
    let vitestConfidence = 0;
    if (["vitest", "@vitest/browser", "@vitest/ui", "@vitest/coverage-v8"].some((dependency) => packageDependencies.has(dependency))) {
        vitestReasons.push("found Vitest dependencies in package.json");
        vitestConfidence += 5;
    }
    const vitestConfigFiles = await findAny(["**/vitest.config.{js,ts,cjs,mjs}", "**/vite.config.{js,ts,cjs,mjs}"], exclude, 5);
    if (vitestConfigFiles.some((uri) => uri.path.includes("vitest.config."))) {
        vitestReasons.push("found Vitest config files");
        vitestConfidence += 4;
    }
    if (vitestConfigFiles.some((uri) => uri.path.includes("vite.config.")) && packageDependencies.has("vitest")) {
        vitestReasons.push("found vite config in a Vitest workspace");
        vitestConfidence += 1;
    }
    if (jsTests.length > 0 && packageDependencies.has("vitest")) {
        vitestReasons.push("found JavaScript/TypeScript test file patterns");
        vitestConfidence += 1;
    }
    if (vitestConfidence > 0) {
        detections.push({
            family: "vitest",
            label: familyLabel("vitest"),
            confidence: vitestConfidence,
            reasons: vitestReasons,
            recommendedExtensions: [...FAMILY_SPECS.vitest.recommendedExtensions],
        });
    }

    return detections.sort((a, b) => b.confidence - a.confidence || a.family.localeCompare(b.family));
}

export function selectEffectiveFamily(configuredFamily: StructuredTestingConfiguredFamily, detections: StructuredTestingDetection[]): StructuredTestingFamily {
    if (configuredFamily !== "auto") return configuredFamily;
    return detections[0]?.family ?? "generic";
}

export function shouldUseFamilyIncludes(configuredInclude: string[]): boolean {
    return arraysEqual(configuredInclude, GENERIC_INCLUDE);
}

export function shouldUseFamilyExcludes(configuredExclude: string[]): boolean {
    return arraysEqual(configuredExclude, GENERIC_EXCLUDE);
}
