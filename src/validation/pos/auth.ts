import { z } from "zod";

export const cashierLoginSchema = z.preprocess(
    // email is the older name of identifier
    (body: any) => (body && typeof body === "object" ? { ...body, identifier: body.identifier ?? body.email } : body),
    z.object({
        identifier: z.string({ required_error: "identifier is required (phone, user name or email)" })
            .trim().min(1, "identifier is required (phone, user name or email)").max(255),
        password: z.string({ required_error: "Password is required" }).min(1, "Password is required"),
        fcmToken: z.string().nullable().optional(),
    })
);
