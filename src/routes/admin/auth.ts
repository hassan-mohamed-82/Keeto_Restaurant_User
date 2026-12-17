import { Router } from "express";
import { login, logout, refresh } from "../../controllers/admin/auth";
import { authenticated } from "../../middlewares/authenticated";
import { catchAsync } from "../../utils/catchAsync";
import { validate } from "../../middlewares/validation";
import { loginSchema } from "../../validation/admin/auth";

const router = Router();

router.post("/login", validate(loginSchema), catchAsync(login));
// No `authenticated` here: the access token is already expired when this is called
router.post("/refresh", catchAsync(refresh));
router.post("/logout", authenticated, catchAsync(logout));

export default router;