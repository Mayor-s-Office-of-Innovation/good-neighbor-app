import { formatDateTime } from "../../../../frontend/src/i18n/dates.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import {
  trainingFields,
  trainingRoles,
} from "../../../../backend/src/lib/training-details.js";
import { writeWorkbook } from "./workbook.js";

export function exportSession({ session, attendees, notes }) {
  const label = (key) => t(`training.${key}`);
  const details = (set) =>
    trainingFields.map((field) => {
      if (field !== "role") return set[field] ?? "";
      const index = trainingRoles.indexOf(set.role);
      return index < 0 ? "" : label(`role${index}`);
    });
  const invitation = (record) =>
    label(
      {
        accepted: "mailAccepted",
        manual: "manualSent",
        existing: "existingMembership",
        delivery_failed: "deliveryFailed",
        delivery_unknown: "deliveryUnknown",
      }[record.invitationStatus] ?? "pending",
    );
  const sheets = [
    {
      name: label("attendance"),
      rows: [
        [
          ...trainingFields.map(label),
          label("groupHeader"),
          label("checkedIn"),
        ],
        ...attendees.map((record) => [
          ...details(record.details[0]),
          record.group,
          formatDateTime(record.checkedInAt, {
            dateStyle: "short",
            timeStyle: "short",
          }),
        ]),
      ],
    },
    {
      name: label("invitations"),
      rows: [
        [...trainingFields.map(label), label("invitationStatus")],
        ...attendees
          .filter((record) => record.needsInvite)
          .map((record) => [...details(record.details[0]), invitation(record)]),
      ],
    },
    {
      name: label("confirmedDetails"),
      rows: [
        [...trainingFields.map(label), label("coreSaveStatus")],
        ...attendees.flatMap((record) =>
          record.details.map((set, index) => [
            ...details(set),
            record.corrections?.[index]?.status === "saved"
              ? label("coreSaved")
              : "",
          ]),
        ),
      ],
    },
    {
      name: label("notes"),
      rows: [[label("note")], ...notes.map(({ text }) => [text])],
    },
  ];
  const url = URL.createObjectURL(writeWorkbook(sheets));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${session.name.replace(/[^\p{L}\p{N} -]/gu, "_")}.xlsx`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
