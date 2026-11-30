import { expect } from "chai";
import { createRequire } from "module";
import * as path from "path";
import * as jwt from "jsonwebtoken";

/**
 * A token the library refuses - expired, signed by another base, broken - is
 * the end of the session for the client, the same answer as a logged out
 * device ("Logged in device not found"): the storefront and the app end the
 * session by it. Not an error of the server: nothing goes to its error log.
 *
 * Both the sources and the compiled pair are run: the stand loads the `.js`.
 */
for (const ext of ["ts", "js"]) {
  describe(`JWTAuth.verify, a refused token (${ext})`, function () {
    const SECRET = "test-secret";
    const realGlobals: Record<string, unknown> = {};
    const realSecret = process.env.JWT_SECRET;
    let JWTAuth: any;
    let errors: unknown[];

    const load = createRequire(path.join(__dirname, "jwt.test.ts"));
    const data = { userId: "user-1", deviceId: "device-1", sessionId: "session-1" };

    before(function () {
      for (const name of ["sails", "User", "UserDevice"]) realGlobals[name] = (global as any)[name];
      errors = [];
      (global as any).sails = { log: { error: (...args: unknown[]) => errors.push(args), debug: () => {}, warn: () => {} } };
      (global as any).User = { findOne: async () => ({ id: data.userId, isDeleted: false }) };
      (global as any).UserDevice = { findOne: async () => ({ id: data.deviceId, isLoggedIn: true }) };
      process.env.JWT_SECRET = SECRET;
      JWTAuth = load(`../../lib/jwt.${ext}`).JWTAuth;
    });

    after(function () {
      for (const [name, value] of Object.entries(realGlobals)) (global as any)[name] = value;
      process.env.JWT_SECRET = realSecret;
    });

    beforeEach(function () {
      errors.length = 0;
    });

    const refusal = async (token: string) => {
      try {
        await JWTAuth.verify(token);
      } catch (error) {
        return error;
      }
      return null;
    };

    it("takes a valid token of a logged in device", async function () {
      const token = jwt.sign({ data }, SECRET, { expiresIn: 60 });
      expect(await JWTAuth.verify(token)).to.deep.equal(data);
    });

    for (const [what, token] of [
      ["an expired token", () => jwt.sign({ data, exp: Math.floor(Date.now() / 1000) - 60 }, SECRET)],
      ["a token signed by another base", () => jwt.sign({ data }, "another-secret", { expiresIn: 60 })],
      ["a broken token", () => "not.a.token"],
    ] as Array<[string, () => string]>) {
      it(`${what}: "Logged in device not found", no error logged`, async function () {
        expect(await refusal(token())).to.equal("Logged in device not found");
        expect(errors).to.have.length(0);
      });
    }
  });
}
