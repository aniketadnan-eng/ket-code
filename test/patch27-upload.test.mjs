// KetCode PATCH 27 - ChatGPT file upload attach verification.
// Tests countAttachChips and pickAttachInput exported functions.
import { describe, expect, it } from "vitest";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const { countAttachChips, pickAttachInput } = require(path.join(appRoot, "electron", "webconsult.cjs"));

// ---- countAttachChips tests ----
describe("PATCH 27: countAttachChips", () => {
  it("returns { count: 1, state: 'ok' } when exactly one matching chip exists", () => {
    const labels = ["Remove test.pdf"];
    const result = countAttachChips(labels, "test.pdf");
    expect(result.count).toBe(1);
    expect(result.state).toBe("ok");
  });

  it("returns { count: 0, state: 'missing' } when no matching chip exists", () => {
    const labels = ["Remove other.pdf", "<filename>"];
    const result = countAttachChips(labels, "test.pdf");
    expect(result.count).toBe(0);
    expect(result.state).toBe("missing");
  });

  it("returns count 3, state 'duplicate' when three matching chips exist", () => {
    const labels = [
      "MAT125_Vector_Space_Basis_Practice_Workbook(20261206-102746-",
      "Remove MAT125_Vector_Space_Basis_Practice_Workbook(20261206-",
      "Remove MAT125_Vector_Space_Basis_Practice_Workbook.pdf",
      "MAT125_Vector_Space_Basis_Practice_Workbook(20261206-102746)",
      "Remove MAT125_Vector_Space_Basis_Practice_Workbook(20261206-",
      "File upload pending"
    ];
    const result = countAttachChips(labels, "MAT125_Vector_Space_Basis_Practice_Workbook.pdf");
    expect(result.count).toBe(3);
    expect(result.state).toBe("duplicate");
  });

  it("counts chips correctly with underscores in filename", () => {
    const labels = ["Remove my_file_test.pdf", "Remove other_file.png"];
    const result = countAttachChips(labels, "my_file_test.pdf");
    expect(result.count).toBe(1);
    expect(result.state).toBe("ok");
  });

  it("counts chips correctly with parentheses in filename", () => {
    const labels = ["Remove notes (final).pdf", "Remove draft.pdf"];
    const result = countAttachChips(labels, "notes (final).pdf");
    expect(result.count).toBe(1);
    expect(result.state).toBe("ok");
  });

  it("does not count a 'Remove <other file>' label", () => {
    const labels = ["Remove different.pdf", "Remove this_file.txt"];
    const result = countAttachChips(labels, "this_file.txt");
    expect(result.count).toBe(1);
    expect(result.state).toBe("ok");
  });

  it("does not count non-Remove labels ('<filename>')", () => {
    const labels = ["test.pdf", "Remove test.pdf"];
    const result = countAttachChips(labels, "test.pdf");
    expect(result.count).toBe(1);
    expect(result.state).toBe("ok");
  });

  it("returns missing for empty labels array", () => {
    const result = countAttachChips([], "test.pdf");
    expect(result.count).toBe(0);
    expect(result.state).toBe("missing");
  });

  it("handles null/undefined labels gracefully", () => {
    expect(countAttachChips(null, "test.pdf").count).toBe(0);
    expect(countAttachChips(undefined, "test.pdf").count).toBe(0);
  });

  it("ignores non-string labels", () => {
    const labels = [null, undefined, 123, {}, "Remove test.pdf", true];
    const result = countAttachChips(labels, "test.pdf");
    expect(result.count).toBe(1);
    expect(result.state).toBe("ok");
  });
});

// ---- pickAttachInput tests ----
describe("PATCH 27: pickAttachInput", () => {
  const inputs = [
    { ariaLabel: "Take a photo", accept: "image/*" },
    { ariaLabel: "Attach photos or videos", accept: "image/*,video/*" },
    { ariaLabel: "Attach photos", accept: "image/*" },
    { ariaLabel: "Attach files", accept: "" }
  ];

  it("returns index 3 when ariaLabel is exactly 'Attach files'", () => {
    expect(pickAttachInput(inputs)).toBe(3);
  });

  it("returns 0 when ariaLabel matches after reverse (priority is always exact match)", () => {
    const shuffled = [...inputs].reverse();
    // After reverse: [0]="Attach files", [1]="Attach photos", [2]="Attach photos or videos", [3]="Take a photo"
    expect(pickAttachInput(shuffled)).toBe(0); // "Attach files" is now at index 0
  });

  it("returns last one with empty accept when no ariaLabel matches", () => {
    const noMatch = [
      { ariaLabel: "Take a photo", accept: "image/*" },
      { ariaLabel: "Upload", accept: "" },
      { ariaLabel: "Attach", accept: "image/*" }
    ];
    expect(pickAttachInput(noMatch)).toBe(1); // last with empty accept
  });

  it("returns last index when no empty accept", () => {
    const noEmptyAccept = [
      { ariaLabel: "Take a photo", accept: "image/*" },
      { ariaLabel: "Attach photos", accept: "image/*" }
    ];
    expect(pickAttachInput(noEmptyAccept)).toBe(1);
  });

  it("returns -1 for empty array", () => {
    expect(pickAttachInput([])).toBe(-1);
  });

  it("returns -1 for null/undefined input", () => {
    expect(pickAttachInput(null)).toBe(-1);
    expect(pickAttachInput(undefined)).toBe(-1);
  });
});