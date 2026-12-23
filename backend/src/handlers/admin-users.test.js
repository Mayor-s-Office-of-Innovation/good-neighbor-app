import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminDisableUserCommand,
  AdminGetUserCommand,
  AdminListGroupsForUserCommand,
  AdminRemoveUserFromGroupCommand,
  AdminResetUserPasswordCommand,
  AdminUpdateUserAttributesCommand,
  AdminUserGlobalSignOutCommand,
  ListUsersInGroupCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { cognitoSend, ddbSend } = vi.hoisted(() => ({
  cognitoSend: vi.fn(),
  ddbSend: vi.fn(),
}));

vi.mock("@aws-sdk/client-cognito-identity-provider", async (importOriginal) => {
  const actual =
    /** @type {typeof import("@aws-sdk/client-cognito-identity-provider")} */ (
      await importOriginal()
    );
  return {
    ...actual,
    CognitoIdentityProviderClient: class {
      send = cognitoSend;
    },
  };
});
vi.mock("../db.js", () => ({ ddb: { send: ddbSend } }));

const {
  loadAdminDirectory,
  getAdminSession,
  getMyProfile,
  updateMyProfile,
  inviteAdminUser,
  lookupAdminInvitation,
  reinstateAdminUser,
  reinviteAdminUser,
  resetAdminUserPassword,
  suspendAdminUser,
  updateAdminUserRole,
} = await import("./admin-users.js");

beforeEach(() => {
  cognitoSend.mockReset();
  ddbSend.mockReset();
  ddbSend.mockResolvedValue({});
  vi.stubEnv("COGNITO_USER_POOL_ID", "pool-1");
  vi.stubEnv("DYNAMO_TABLE", "gnp-test-app");
  vi.stubEnv("S3_UPLOAD_BUCKET", "uploads");
  vi.stubEnv("SQS_QUEUE_URL", "queue");
});

describe("My profile", () => {
  it("reads current names from Cognito for the caller", async () => {
    const current = user("caller@example.org", "caller-sub");
    current.UserAttributes.push(
      { Name: "given_name", Value: "Current" },
      { Name: "family_name", Value: "Name" },
    );
    cognitoSend.mockResolvedValue(current);
    ddbSend.mockResolvedValue({
      Item: {
        userId: "manager-1",
        status: "active",
        cognitoSubject: "caller-sub",
      },
    });
    const response = await call(getMyProfile, event());
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(String(response.body)).profile).toEqual({
      firstName: "Current",
      lastName: "Name",
      phone: "",
      phoneExtension: "",
      email: "caller@example.org",
      role: "compliance-supervisor",
      directoryUserId: "manager-1",
    });
    expect(cognitoSend.mock.calls[0][0].input.Username).toBe(
      "caller@example.org",
    );
  });

  it("allows a Compliance manager to edit their own names and syncs the directory", async () => {
    cognitoSend
      .mockResolvedValueOnce(user("caller@example.org", "caller-sub"))
      .mockResolvedValue({});
    ddbSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Item: {
          pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
          sk: "MANAGER#caller@example.org",
          userId: "manager-1",
          status: "active",
          cognitoSubject: "caller-sub",
        },
      })
      .mockResolvedValue({});
    const request = event({ firstName: " Updated ", lastName: "Name" });
    request.requestContext.authorizer.jwt.claims["cognito:groups"] =
      "compliance-manager";
    const response = await call(updateMyProfile, request);
    expect(response.statusCode).toBe(200);
    expect(cognitoSend.mock.calls[1][0].input).toMatchObject({
      Username: "caller@example.org",
      UserAttributes: [
        { Name: "given_name", Value: "Updated" },
        { Name: "family_name", Value: "Name" },
        { Name: "name", Value: "Updated Name" },
      ],
    });
    expect(ddbSend.mock.calls[3][0]).toBeInstanceOf(UpdateCommand);
    expect(
      ddbSend.mock.calls[3][0].input.ExpressionAttributeValues[":subject"],
    ).toBe("caller-sub");
  });

  it("repairs Cognito after the directory update fails and does not report success", async () => {
    const directory = {
      pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
      sk: "MANAGER#caller@example.org",
      cognitoSubject: "caller-sub",
      firstName: "Before",
      lastName: "Name",
      name: "Before Name",
    };
    cognitoSend.mockImplementation(async (command) =>
      command instanceof AdminGetUserCommand
        ? user("caller@example.org", "caller-sub")
        : {},
    );
    ddbSend.mockImplementation(async (command) => {
      if (command instanceof GetCommand) return { Item: directory };
      if (
        command instanceof UpdateCommand &&
        command.input.Key?.pk === directory.pk
      ) {
        throw Object.assign(new Error("directory conflict"), {
          name: "ConditionalCheckFailedException",
        });
      }
      return {};
    });
    await expect(
      call(updateMyProfile, event({ firstName: "After", lastName: "Name" })),
    ).rejects.toThrow("directory conflict");
    const mutations = cognitoSend.mock.calls
      .map(([command]) => command)
      .filter((command) => command instanceof AdminUpdateUserAttributesCommand);
    expect(
      mutations.map((command) => command.input.UserAttributes?.[0].Value),
    ).toEqual(["After", "Before"]);
    expect(
      ddbSend.mock.calls.some(([command]) => command instanceof DeleteCommand),
    ).toBe(true);
  });

  it.each(["email", "role", "username", "subject"])(
    "rejects attempts to change %s",
    async (field) => {
      const response = await call(
        updateMyProfile,
        event({ firstName: "A", lastName: "B", [field]: "other" }),
      );
      expect(response.statusCode).toBe(400);
      expect(cognitoSend).not.toHaveBeenCalled();
    },
  );

  it.each(["compliance-manager", "compliance-supervisor"])(
    "updates the contact phone for %s",
    async (role) => {
      cognitoSend
        .mockResolvedValueOnce(user("caller@example.org", "caller-sub"))
        .mockResolvedValue({});
      ddbSend.mockImplementation(async (command) =>
        command instanceof GetCommand && role === "compliance-manager"
          ? {
              Item: {
                pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
                sk: "MANAGER#caller@example.org",
                cognitoSubject: "caller-sub",
                userId: "manager-1",
                status: "active",
              },
            }
          : {},
      );
      const request = event({
        firstName: "A",
        lastName: "B",
        phone: "(415) 555-1234",
        phoneExtension: "0123",
      });
      request.requestContext.authorizer.jwt.claims["cognito:groups"] = role;
      const response = await call(updateMyProfile, request);
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(String(response.body)).profile.phone).toBe(
        "+14155551234",
      );
      expect(cognitoSend.mock.calls[1][0].input.UserAttributes).toContainEqual({
        Name: "phone_number",
        Value: "+14155551234",
      });
      expect(
        ddbSend.mock.calls.some(
          ([command]) =>
            command.input.ExpressionAttributeValues?.[":phone"] ===
            "+14155551234",
        ),
      ).toBe(true);
      expect(JSON.parse(String(response.body)).profile.phoneExtension).toBe(
        "0123",
      );
      expect(
        ddbSend.mock.calls.some(
          ([command]) =>
            command.input.ExpressionAttributeValues?.[":extension"] === "0123",
        ),
      ).toBe(true);
    },
  );

  it("loads a supervisor extension saved without a manager directory record", async () => {
    cognitoSend.mockResolvedValue(user("caller@example.org", "caller-sub"));
    ddbSend.mockImplementation(async (command) =>
      command instanceof GetCommand &&
      command.input.Key?.pk === "ADMIN_PROFILE#caller-sub"
        ? { Item: { phoneExtension: "0042" } }
        : {},
    );
    const response = await call(getMyProfile, event());
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(String(response.body)).profile.phoneExtension).toBe(
      "0042",
    );
  });

  it("clears an extension while preserving an unchanged phone", async () => {
    cognitoSend.mockResolvedValue(user("caller@example.org", "caller-sub"));
    ddbSend.mockResolvedValue({});
    const response = await call(
      updateMyProfile,
      event({ firstName: "A", lastName: "B", phoneExtension: "" }),
    );
    expect(response.statusCode).toBe(200);
    const write = ddbSend.mock.calls.find(
      ([command]) =>
        command.input.ExpressionAttributeValues?.[":extension"] === "",
    )?.[0];
    expect(write.input.UpdateExpression).toContain(
      "phoneExtension = :extension",
    );
    expect(write.input.UpdateExpression).not.toContain("phone = :phone");
  });

  it.each(["", "123", "not a phone"])(
    "rejects invalid phone %s before writing",
    async (phone) => {
      const response = await call(
        updateMyProfile,
        event({ firstName: "A", lastName: "B", phone }),
      );
      expect(response.statusCode).toBe(400);
      expect(cognitoSend).not.toHaveBeenCalled();
    },
  );

  it("rejects blank names", async () => {
    const response = await call(
      updateMyProfile,
      event({ firstName: " ", lastName: "Name" }),
    );
    expect(response.statusCode).toBe(400);
    expect(cognitoSend).not.toHaveBeenCalled();
  });

  it("rejects a non-admin before accessing identity data", async () => {
    const request = event();
    request.requestContext.authorizer.jwt.claims["cognito:groups"] = "";
    expect((await call(getMyProfile, request)).statusCode).toBe(403);
    expect(cognitoSend).not.toHaveBeenCalled();
  });

  it("rejects an identity whose subject does not match the token", async () => {
    cognitoSend.mockResolvedValue(user("caller@example.org", "other-sub"));
    expect(
      (await call(updateMyProfile, event({ firstName: "A", lastName: "B" })))
        .statusCode,
    ).toBe(403);
    expect(cognitoSend).toHaveBeenCalledTimes(1);
    expect(
      ddbSend.mock.calls.some(([command]) => command instanceof GetCommand),
    ).toBe(false);
  });

  it("does not update another identity's directory record", async () => {
    cognitoSend.mockResolvedValue(user("caller@example.org", "caller-sub"));
    ddbSend.mockResolvedValue({ Item: { cognitoSubject: "other-sub" } });
    expect(
      (await call(updateMyProfile, event({ firstName: "A", lastName: "B" })))
        .statusCode,
    ).toBe(409);
    expect(cognitoSend).toHaveBeenCalledTimes(1);
  });
});

describe("Compliance administrator lifecycle", () => {
  it.each([
    { role: "compliance-supervisor", flag: undefined, expected: undefined },
    { role: "compliance-supervisor", flag: "true", expected: true },
    { role: "compliance-manager", flag: "true", expected: undefined },
  ])(
    "advertises policy authoring to $role only when enabled ($flag)",
    async ({ role, flag, expected }) => {
      const original = process.env.POLICY_EDITOR_ENABLED;
      vi.stubEnv("POLICY_EDITOR_ENABLED", flag);
      try {
        cognitoSend.mockResolvedValue(user("caller@example.org", "caller-sub"));
        const request = event();
        request.requestContext.authorizer.jwt.claims["cognito:groups"] = role;
        const response = await call(getAdminSession, request);
        expect(response.statusCode).toBe(200);
        expect(
          JSON.parse(String(response.body)).capabilities.managePolicies,
        ).toBe(expected);
      } finally {
        vi.stubEnv("POLICY_EDITOR_ENABLED", original);
      }
    },
  );

  it.each([
    ["compliance-manager", "true", true],
    ["compliance-supervisor", "true", true],
    ["compliance-supervisor", "false", undefined],
  ])(
    "advertises typed dashboard help for %s with rollout %s",
    async (role, flag, expected) => {
      const original = process.env.DASHBOARD_SUPPORT_ENABLED;
      vi.stubEnv("DASHBOARD_SUPPORT_ENABLED", flag);
      try {
        cognitoSend.mockResolvedValue(user("caller@example.org", "caller-sub"));
        const request = event();
        request.requestContext.authorizer.jwt.claims["cognito:groups"] = role;
        const response = await call(getAdminSession, request);
        expect(response.statusCode).toBe(200);
        expect(
          JSON.parse(String(response.body)).capabilities.askDashboardHelp,
        ).toBe(expected);
      } finally {
        vi.stubEnv("DASHBOARD_SUPPORT_ENABLED", original);
      }
    },
  );

  it("records email verification after an invited administrator authenticates", async () => {
    cognitoSend
      .mockResolvedValueOnce(
        user("caller@example.org", "caller-sub", "CONFIRMED", false),
      )
      .mockResolvedValueOnce({});

    const response = await call(getAdminSession, event());

    expect(response.statusCode).toBe(200);
    expect(cognitoSend.mock.calls[1][0]).toBeInstanceOf(
      AdminUpdateUserAttributesCommand,
    );
    expect(cognitoSend.mock.calls[1][0].input).toMatchObject({
      Username: "caller@example.org",
      UserAttributes: [{ Name: "email_verified", Value: "true" }],
    });
  });

  it("rejects an invalid invitation email before calling Cognito", async () => {
    const response = await call(
      inviteAdminUser,
      event({
        email: "not-an-email",
        firstName: "New",
        lastName: "Admin",
        role: "compliance-manager",
      }),
    );

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "valid_email_required",
    });
    expect(cognitoSend).not.toHaveBeenCalled();
  });

  it("deletes a newly created account when group assignment fails", async () => {
    const assignmentError = new Error("group unavailable");
    cognitoSend
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(assignmentError)
      .mockResolvedValueOnce({});

    const response = await call(
      inviteAdminUser,
      event({
        email: "new@example.org",
        firstName: "New",
        lastName: "Admin",
        phone: "415-555-0100",
        role: "compliance-manager",
      }),
    );

    expect(response.statusCode).toBe(502);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "admin_group_assignment_failed",
      rollback: "completed",
    });
    expect(cognitoSend.mock.calls[0][0]).toBeInstanceOf(AdminCreateUserCommand);
    expect(cognitoSend.mock.calls[1][0]).toBeInstanceOf(
      AdminAddUserToGroupCommand,
    );
    expect(cognitoSend.mock.calls[2][0]).toBeInstanceOf(AdminDeleteUserCommand);
  });

  it("repairs a pre-existing account with no group memberships", async () => {
    const exists = new Error("exists");
    exists.name = "UsernameExistsException";
    cognitoSend
      .mockRejectedValueOnce(exists)
      .mockResolvedValueOnce(user("new@example.org", "new-sub"))
      .mockResolvedValueOnce({ Groups: [] })
      .mockResolvedValueOnce({});

    const response = await call(
      inviteAdminUser,
      event({
        email: "new@example.org",
        firstName: "New",
        lastName: "Admin",
        phone: "415-555-0100",
        role: "compliance-manager",
      }),
    );

    expect(response.statusCode).toBe(201);
    expect(cognitoSend.mock.calls[1][0]).toBeInstanceOf(AdminGetUserCommand);
    expect(cognitoSend.mock.calls[2][0]).toBeInstanceOf(
      AdminListGroupsForUserCommand,
    );
    expect(cognitoSend.mock.calls[3][0]).toBeInstanceOf(
      AdminAddUserToGroupCommand,
    );
  });

  it("reuses an active Supervisor account for a matching program manager", async () => {
    ddbSend
      .mockResolvedValueOnce({
        Item: {
          pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
          sk: "MANAGER#supervisor@example.org",
          userId: "manager-1",
          firstName: "Existing",
          lastName: "Supervisor",
          email: "supervisor@example.org",
          phone: "415-555-0100",
        },
      })
      .mockResolvedValueOnce({});
    const exists = new Error("exists");
    exists.name = "UsernameExistsException";
    cognitoSend
      .mockRejectedValueOnce(exists)
      .mockResolvedValueOnce(user("supervisor@example.org", "supervisor-sub"))
      .mockResolvedValueOnce({
        Groups: [{ GroupName: "compliance-supervisor" }],
      });

    const response = await call(
      inviteAdminUser,
      event({
        email: "supervisor@example.org",
        firstName: "Existing",
        lastName: "Supervisor",
        phone: "415-555-0100",
        role: "compliance-manager",
      }),
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(String(response.body))).toMatchObject({
      user: { role: "compliance-supervisor" },
      invitationStatus: "active",
    });
    expect(
      cognitoSend.mock.calls.some(
        ([command]) => command instanceof AdminAddUserToGroupCommand,
      ),
    ).toBe(false);
    expect(ddbSend.mock.calls[1][0]).toBeInstanceOf(UpdateCommand);
    expect(
      ddbSend.mock.calls[1][0].input.ExpressionAttributeValues,
    ).toMatchObject({ ":role": "compliance-supervisor" });
  });

  it("links a matching imported Compliance manager when Cognito is created later", async () => {
    ddbSend
      .mockResolvedValueOnce({
        Item: {
          pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
          sk: "MANAGER#imported@example.org",
          userId: "manager-1",
          firstName: "Imported",
          lastName: "Manager",
          email: "imported@example.org",
          phone: "415-555-0100",
          departmentId: "dph",
        },
      })
      .mockResolvedValueOnce({});
    cognitoSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(user("imported@example.org", "imported-sub"));

    const response = await call(
      inviteAdminUser,
      event({
        email: "imported@example.org",
        firstName: "Imported",
        lastName: "Manager",
        phone: "415-555-0100",
        departmentId: "dph",
        role: "compliance-manager",
      }),
    );

    expect(response.statusCode).toBe(201);
    const createUser = cognitoSend.mock.calls[0][0];
    expect(createUser).toBeInstanceOf(AdminCreateUserCommand);
    expect(createUser.input.UserAttributes).toContainEqual({
      Name: "phone_number",
      Value: "+14155550100",
    });
    const update = ddbSend.mock.calls[1][0];
    expect(update).toBeInstanceOf(UpdateCommand);
    expect(update.input.ExpressionAttributeValues).toMatchObject({
      ":subject": "imported-sub",
      ":role": "compliance-manager",
    });
  });

  it("adds the destination role before removing old memberships", async () => {
    ddbSend.mockResolvedValue({});
    cognitoSend.mockImplementation(async (command) => {
      if (command instanceof AdminGetUserCommand)
        return user("manager@example.org", "manager-sub");
      if (command instanceof ListUsersInGroupCommand)
        return { Users: [user("supervisor@example.org", "supervisor-sub")] };
      if (
        command instanceof AdminRemoveUserFromGroupCommand &&
        command.input.GroupName === "central-admin"
      ) {
        throw new Error("temporary cleanup failure");
      }
      return {};
    });

    const response = await call(
      updateAdminUserRole,
      event(
        { role: "compliance-manager" },
        { username: "manager@example.org" },
      ),
    );
    const commands = cognitoSend.mock.calls.map(([command]) => command);
    const addIndex = commands.findIndex(
      (command) => command instanceof AdminAddUserToGroupCommand,
    );
    const removeIndex = commands.findIndex(
      (command) => command instanceof AdminRemoveUserFromGroupCommand,
    );
    expect(addIndex).toBeGreaterThan(-1);
    expect(removeIndex).toBeGreaterThan(addIndex);
    expect(JSON.parse(String(response.body))).toMatchObject({
      warning: "role_cleanup_incomplete",
      cleanupFailures: ["central-admin"],
    });
    expect(ddbSend.mock.calls[0][0]).toBeInstanceOf(PutCommand);
    expect(ddbSend.mock.calls.at(-1)?.[0]).toBeInstanceOf(DeleteCommand);
    expect(ddbSend.mock.calls.at(-1)?.[0].input).toMatchObject({
      ConditionExpression: "#token = :token",
      ExpressionAttributeNames: { "#token": "token" },
    });
  });

  it("serializes concurrent suspensions so both cannot pass the invariant check", async () => {
    let locked = false;
    ddbSend.mockImplementation(async (command) => {
      if (command instanceof PutCommand) {
        if (locked) {
          const conflict = new Error("locked");
          conflict.name = "ConditionalCheckFailedException";
          throw conflict;
        }
        locked = true;
      }
      if (command instanceof DeleteCommand) locked = false;
      return {};
    });
    /** @type {((value?: unknown) => void) | undefined} */
    let releaseSupervisorList;
    const supervisorListBlocked = new Promise((resolve) => {
      releaseSupervisorList = resolve;
    });
    cognitoSend.mockImplementation(async (command) => {
      if (command instanceof AdminGetUserCommand) {
        const username = String(command.input.Username);
        return user(username, `${username}-sub`);
      }
      if (command instanceof ListUsersInGroupCommand) {
        await supervisorListBlocked;
        return {
          Users: [
            user("one@example.org", "one@example.org-sub"),
            user("two@example.org", "two@example.org-sub"),
          ],
        };
      }
      if (command instanceof AdminDisableUserCommand) return {};
      return {};
    });

    const first = call(
      suspendAdminUser,
      event(undefined, { username: "one@example.org" }),
    );
    await vi.waitFor(() => expect(locked).toBe(true));
    const second = await call(
      suspendAdminUser,
      event(undefined, { username: "two@example.org" }),
    );
    releaseSupervisorList?.();
    const firstResponse = await first;

    expect(firstResponse.statusCode).toBe(200);
    expect(JSON.parse(String(firstResponse.body))).toMatchObject({
      user: { enabled: false, lifecycleStatus: "suspended" },
    });
    expect(second.statusCode).toBe(409);
    expect(JSON.parse(String(second.body))).toEqual({
      error: "admin_user_change_in_progress",
    });
    expect(
      cognitoSend.mock.calls.filter(
        ([command]) => command instanceof AdminDisableUserCommand,
      ),
    ).toHaveLength(1);
    expect(
      cognitoSend.mock.calls.filter(
        ([command]) => command instanceof AdminUserGlobalSignOutCommand,
      ),
    ).toHaveLength(1);
  });

  it("reports a suspension as done when only the follow-up sign-out fails", async () => {
    ddbSend.mockResolvedValue({});
    vi.spyOn(console, "error").mockImplementation(() => {});
    cognitoSend.mockImplementation(async (command) => {
      if (command instanceof AdminGetUserCommand) {
        const username = String(command.input.Username);
        return user(username, `${username}-sub`);
      }
      if (command instanceof ListUsersInGroupCommand) {
        return {
          Users: [
            user("one@example.org", "one@example.org-sub"),
            user("two@example.org", "two@example.org-sub"),
          ],
        };
      }
      if (command instanceof AdminUserGlobalSignOutCommand) {
        throw Object.assign(new Error("throttled"), {
          name: "TooManyRequestsException",
        });
      }
      return {};
    });

    const response = await call(
      suspendAdminUser,
      event(undefined, { username: "one@example.org" }),
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(String(response.body))).toMatchObject({
      user: { enabled: false },
      signOut: "failed",
    });
    expect(
      cognitoSend.mock.calls.filter(
        ([command]) => command instanceof AdminDisableUserCommand,
      ),
    ).toHaveLength(1);
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).toContain("AdminSignOutFailed");
    expect(logged).not.toContain("one@example.org");
  });

  it("blocks self-reinstate and self-promotion to supervisor", async () => {
    cognitoSend.mockResolvedValue(user("caller@example.org", "caller-sub"));
    const selfReinstate = await call(
      reinstateAdminUser,
      event(undefined, { username: "caller@example.org" }),
    );
    expect(selfReinstate.statusCode).toBe(409);
    expect(JSON.parse(String(selfReinstate.body))).toEqual({
      error: "cannot_reinstate_self",
    });

    ddbSend.mockResolvedValueOnce({});
    ddbSend.mockResolvedValueOnce({});
    const selfPromote = await call(
      updateAdminUserRole,
      event(
        { role: "compliance-supervisor" },
        { username: "caller@example.org" },
      ),
    );
    expect(selfPromote.statusCode).toBe(409);
    expect(JSON.parse(String(selfPromote.body))).toEqual({
      error: "cannot_change_own_role",
    });
  });

  it("resends a pending invitation for an administrator", async () => {
    cognitoSend
      .mockResolvedValueOnce(
        user("invited@example.org", "invited-sub", "FORCE_CHANGE_PASSWORD"),
      )
      .mockResolvedValueOnce({ Groups: [{ GroupName: "compliance-manager" }] })
      .mockResolvedValueOnce({});

    const response = await call(
      reinviteAdminUser,
      event(undefined, { username: "invited@example.org" }),
    );

    expect(response.statusCode).toBe(200);
    expect(cognitoSend.mock.calls[2][0]).toBeInstanceOf(AdminCreateUserCommand);
    expect(cognitoSend.mock.calls[2][0].input).toMatchObject({
      MessageAction: "RESEND",
      Username: "invited@example.org",
    });
  });

  it("sends password-reset instructions only for an active administrator", async () => {
    cognitoSend
      .mockResolvedValueOnce(
        user("active@example.org", "active-sub", "CONFIRMED"),
      )
      .mockResolvedValueOnce({
        Groups: [{ GroupName: "compliance-supervisor" }],
      })
      .mockResolvedValueOnce({});

    const response = await call(
      resetAdminUserPassword,
      event(undefined, { username: "active@example.org" }),
    );

    expect(response.statusCode).toBe(200);
    expect(cognitoSend.mock.calls[2][0]).toBeInstanceOf(
      AdminResetUserPasswordCommand,
    );
  });

  it("does not reset a password without a verified delivery method", async () => {
    cognitoSend
      .mockResolvedValueOnce(
        user("active@example.org", "active-sub", "CONFIRMED", false),
      )
      .mockResolvedValueOnce({
        Groups: [{ GroupName: "compliance-manager" }],
      });

    const response = await call(
      resetAdminUserPassword,
      event(undefined, { username: "active@example.org" }),
    );

    expect(response.statusCode).toBe(409);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "verified_contact_required",
    });
    expect(cognitoSend).toHaveBeenCalledTimes(2);
  });

  it("does not expose lifecycle actions for a non-administrator Cognito user", async () => {
    cognitoSend
      .mockResolvedValueOnce(
        user("other@example.org", "other-sub", "CONFIRMED"),
      )
      .mockResolvedValueOnce({ Groups: [] });

    const response = await call(
      resetAdminUserPassword,
      event(undefined, { username: "other@example.org" }),
    );

    expect(response.statusCode).toBe(404);
    expect(cognitoSend).toHaveBeenCalledTimes(2);
  });
});

/** @param {string} username @param {string} sub @param {string} [status] @param {boolean} [verified] */
function user(username, sub, status = "CONFIRMED", verified = true) {
  return {
    Username: username,
    Enabled: true,
    UserStatus: status,
    UserAttributes: [
      { Name: "sub", Value: sub },
      { Name: "email", Value: username },
      ...(verified ? [{ Name: "email_verified", Value: "true" }] : []),
    ],
  };
}

/**
 * @param {unknown} body
 * @param {Record<string, string>} pathParameters
 */
function event(body = undefined, pathParameters = {}) {
  return {
    body: body === undefined ? undefined : JSON.stringify(body),
    pathParameters,
    requestContext: {
      authorizer: {
        jwt: {
          claims: {
            "cognito:groups": "compliance-supervisor",
            sub: "caller-sub",
            username: "caller@example.org",
          },
        },
      },
    },
  };
}

/** @param {Function} handler @param {Record<string, unknown>} request */
async function call(handler, request) {
  return /** @type {import("aws-lambda").APIGatewayProxyStructuredResultV2} */ (
    await handler(request, {}, () => {})
  );
}

it("journals name-only saves against existing non-directory profile metadata", async () => {
  cognitoSend.mockResolvedValue(user("caller@example.org", "caller-sub"));
  ddbSend.mockImplementation(async (command) =>
    command instanceof GetCommand &&
    command.input.Key?.pk === "ADMIN_PROFILE#caller-sub"
      ? { Item: { firstName: "Old", lastName: "Name", phoneExtension: "0042" } }
      : {},
  );
  const response = await call(
    updateMyProfile,
    event({ firstName: "New", lastName: "Name" }),
  );
  expect(response.statusCode).toBe(200);
  expect(
    ddbSend.mock.calls.some(
      ([command]) =>
        command.input.ExpressionAttributeValues?.[":recovery"]?.directoryKey
          ?.pk === "ADMIN_PROFILE#caller-sub",
    ),
  ).toBe(true);
  expect(
    ddbSend.mock.calls.some(
      ([command]) =>
        command.input.Key?.pk === "ADMIN_PROFILE#caller-sub" &&
        command.input.ExpressionAttributeValues?.[":first"] === "New",
    ),
  ).toBe(true);
});

it.each([undefined, "999"])(
  "carries profile extension into a newly invited directory unless supplied (%s)",
  async (extension) => {
    cognitoSend
      .mockRejectedValueOnce(
        Object.assign(new Error("exists"), { name: "UsernameExistsException" }),
      )
      .mockResolvedValueOnce(user("new@example.org", "new-sub"))
      .mockResolvedValueOnce({ Groups: [] })
      .mockResolvedValue({});
    ddbSend.mockImplementation(async (command) =>
      command instanceof GetCommand &&
      command.input.Key?.pk === "ADMIN_PROFILE#new-sub"
        ? { Item: { phoneExtension: "0042" } }
        : {},
    );
    const response = await call(
      inviteAdminUser,
      event({
        email: "new@example.org",
        firstName: "New",
        lastName: "Admin",
        phone: "415-555-0100",
        role: "compliance-manager",
        ...(extension ? { phoneExtension: extension } : {}),
      }),
    );
    expect(response.statusCode).toBe(201);
    const directory = ddbSend.mock.calls.find(
      ([command]) =>
        command instanceof PutCommand &&
        command.input.Item?.pk === "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
    )?.[0].input.Item;
    expect(directory.phoneExtension).toBe(extension || "0042");
  },
);

it("loads paginated account lifecycle statuses by group without per-user lookups", async () => {
  cognitoSend.mockImplementation(async (command) => {
    expect(command).toBeInstanceOf(ListUsersInGroupCommand);
    if (command.input.GroupName !== "compliance-manager") return { Users: [] };
    if (command.input.NextToken)
      return {
        Users: [
          {
            Username: "suspended",
            Enabled: false,
            UserStatus: "FORCE_CHANGE_PASSWORD",
            Attributes: [],
          },
        ],
      };
    return {
      Users: [
        {
          Username: "invited",
          Enabled: true,
          UserStatus: "FORCE_CHANGE_PASSWORD",
          Attributes: [],
        },
        {
          Username: "unconfirmed",
          Enabled: true,
          UserStatus: "UNCONFIRMED",
          Attributes: [],
        },
        {
          Username: "active",
          Enabled: true,
          UserStatus: "CONFIRMED",
          Attributes: [],
        },
      ],
      NextToken: "page-2",
    };
  });
  const users = await loadAdminDirectory();
  expect(
    Object.fromEntries(
      users.map((user) => [user.username, user.lifecycleStatus]),
    ),
  ).toEqual({
    active: "active",
    invited: "invited",
    suspended: "suspended",
    unconfirmed: "invited",
  });
  expect(cognitoSend).toHaveBeenCalledTimes(4);
});

it("skips account enrichment without a configured pool", async () => {
  vi.stubEnv("COGNITO_USER_POOL_ID", "");
  expect(await loadAdminDirectory()).toEqual([]);
  expect(cognitoSend).not.toHaveBeenCalled();
});

it("does not hide a configured pool's directory failures", async () => {
  cognitoSend.mockRejectedValue(new Error("directory unavailable"));
  await expect(loadAdminDirectory()).rejects.toThrow("directory unavailable");
});

describe("invitation directory lookup", () => {
  it("finds a normalized email without requiring a Cognito account and exposes only contact fields", async () => {
    ddbSend.mockResolvedValue({
      Item: {
        pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
        sk: "MANAGER#alex@example.org",
        email: "alex@example.org",
        firstName: "Alex",
        lastName: "Example",
        phone: "415-555-0100",
        phoneExtension: "12",
        departmentId: "example",
        departmentName: "Example department",
        privateField: "internal",
      },
    });
    const response = await call(
      lookupAdminInvitation,
      event({ email: " Alex@Example.org " }),
    );
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(String(response.body))).toEqual({
      profile: {
        email: "alex@example.org",
        firstName: "Alex",
        lastName: "Example",
        phone: "415-555-0100",
        phoneExtension: "12",
        departmentId: "example",
        departmentName: "Example department",
      },
    });
    expect(ddbSend.mock.calls[0][0].input).toMatchObject({
      Key: {
        pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
        sk: "MANAGER#alex@example.org",
      },
      ConsistentRead: true,
    });
    expect(cognitoSend).not.toHaveBeenCalled();
  });

  it("returns null for a new email", async () => {
    const response = await call(
      lookupAdminInvitation,
      event({ email: "new@example.org" }),
    );
    expect(JSON.parse(String(response.body))).toEqual({ profile: null });
  });

  it("rejects malformed addresses before reading the directory", async () => {
    expect(
      (await call(lookupAdminInvitation, event({ email: "invalid" })))
        .statusCode,
    ).toBe(400);
    expect(ddbSend).not.toHaveBeenCalled();
  });

  it("requires a supervisor before reading personal details", async () => {
    const request = event({ email: "alex@example.org" });
    request.requestContext.authorizer.jwt.claims["cognito:groups"] =
      "compliance-manager";
    expect((await call(lookupAdminInvitation, request)).statusCode).toBe(403);
    expect(ddbSend).not.toHaveBeenCalled();
  });

  it("accepts edits to an uninvited directory contact and protects an invited contact", async () => {
    const profile = {
      pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
      sk: "MANAGER#alex@example.org",
      email: "alex@example.org",
      firstName: "Alex",
      lastName: "Example",
      phone: "415-555-0100",
    };
    ddbSend.mockResolvedValueOnce({ Item: profile }).mockResolvedValue({});
    cognitoSend.mockImplementation(async (command) =>
      command instanceof AdminGetUserCommand
        ? user("alex@example.org", "alex-sub")
        : {},
    );
    const body = {
      email: "alex@example.org",
      firstName: "Alex",
      lastName: "Example",
      phone: "+1 (415) 555-0100",
      role: "compliance-supervisor",
    };
    const edits = {
      ...body,
      editDirectoryProfile: true,
      firstName: "Avery",
      phone: "415-555-0199",
      departmentId: "department-2",
      departmentName: "Test department",
    };
    expect((await call(inviteAdminUser, event(edits))).statusCode).toBe(201);
    const update = ddbSend.mock.calls.find(
      ([command]) => command instanceof UpdateCommand,
    )?.[0];
    if (!(update instanceof UpdateCommand))
      throw new Error("Directory update missing");
    expect(update.input.Key).toEqual({ pk: profile.pk, sk: profile.sk });
    expect(update.input.ExpressionAttributeValues).toMatchObject({
      ":firstName": edits.firstName,
      ":phone": edits.phone,
      ":department": edits.departmentId,
      ":departmentName": edits.departmentName,
    });
    ddbSend.mockResolvedValueOnce({
      Item: { ...profile, cognitoSubject: "alex-sub" },
    });
    const conflict = await call(
      inviteAdminUser,
      event({ ...body, editDirectoryProfile: true, firstName: "Different" }),
    );
    expect(conflict.statusCode).toBe(409);
    expect(JSON.parse(String(conflict.body))).toEqual({
      error: "compliance_profile_conflict",
    });
  });
});

describe("account filters", () => {
  it("reads only the caller's page settings without returning database keys", async () => {
    const { readFilters } = await import("./admin-filters.js");
    ddbSend
      .mockResolvedValueOnce({
        Item: {
          pk: "ADMIN_FILTERS#first",
          sk: "#FILTERS",
          sites: { query: "q=Example" },
        },
      })
      .mockResolvedValueOnce({});
    expect(await readFilters("first")).toEqual({
      sites: { query: "q=Example" },
    });
    expect(await readFilters("second")).toEqual({});
    expect(ddbSend.mock.calls.at(-1)?.[0].input.Key.pk).toBe(
      "ADMIN_FILTERS#second",
    );
  });
  it("writes only one page for the authenticated subject and clears it independently", async () => {
    const { saveAdminFilters } = await import("./admin-filters.js");
    for (const query of ["q=Example", ""]) {
      const result = await call(
        saveAdminFilters,
        event({ page: "sites", query }),
      );
      expect(result.statusCode).toBe(200);
      expect(ddbSend.mock.calls.at(-1)?.[0].input).toMatchObject({
        Key: { pk: "ADMIN_FILTERS#caller-sub", sk: "#FILTERS" },
        ExpressionAttributeNames: { "#page": "sites" },
        UpdateExpression: query ? "SET #page = :value" : "REMOVE #page",
      });
    }
  });
  it.each([
    ["administrators", "userStatus=suspended&userRole=compliance-manager"],
    ["policies", "q=Example"],
    ["insights-reports", "reportType=export"],
    ["insights-site", "responseState=&severityBand=minor"],
    ["insights-site", "concern=slowResponse"],
  ])("accepts saved selections for %s", async (page, query) => {
    const { saveAdminFilters } = await import("./admin-filters.js");
    expect(
      (await call(saveAdminFilters, event({ page, query }))).statusCode,
    ).toBe(200);
    expect(
      ddbSend.mock.calls.at(-1)?.[0].input.ExpressionAttributeValues[":value"],
    ).toEqual({ query });
  });
  it("rejects arbitrary storage keys, return links, identity overrides and excessive site selections", async () => {
    const { saveAdminFilters } = await import("./admin-filters.js");
    for (const values of [
      { page: "pk" },
      { query: "return=/profile" },
      {
        page: "insights-reports",
        query: "reportType=report&reportType=invalid",
      },
      { page: "administrators", query: "userStatus=invalid" },
      { page: "administrators", query: "userRole=invalid" },
      { page: "sites", query: "userRole=compliance-manager" },
      { page: "insights-site", query: "concern=invalid" },
      { subject: "other" },
      { page: "insights-trends", trend: { site: Array(51).fill("s") } },
    ]) {
      expect(
        (
          await call(
            saveAdminFilters,
            event({ page: "sites", query: "", ...values }),
          )
        ).statusCode,
      ).toBe(400);
    }
    expect(ddbSend).not.toHaveBeenCalled();
  });
});

it("defaults reminders on and stores only the caller’s account preference", async () => {
  const { notifications } = await import("./admin-notifications.js");
  const request = (method = "GET", body = {}) => {
    const e = event(body);
    return { ...e, requestContext: { ...e.requestContext, http: { method } } };
  };
  expect(
    JSON.parse(String((await call(notifications, request())).body)),
  ).toEqual({ expiryReminders: true });
  expect(
    (await call(notifications, request("PUT", { expiryReminders: false })))
      .statusCode,
  ).toBe(200);
  expect(ddbSend.mock.calls.at(-1)?.[0].input.Item).toEqual({
    pk: "ADMIN_NOTIFICATIONS#caller-sub",
    sk: "#PREFERENCES",
    expiryReminders: false,
  });
  expect(
    (
      await call(
        notifications,
        request("PUT", { expiryReminders: false, subject: "another" }),
      )
    ).statusCode,
  ).toBe(400);
  ddbSend.mockResolvedValueOnce({ Item: { expiryReminders: false } });
  expect(
    JSON.parse(String((await call(notifications, request())).body))
      .expiryReminders,
  ).toBe(false);
});
