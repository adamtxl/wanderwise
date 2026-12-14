// A shared browser cookie can change accounts while a tab still shows the
// previous account. Routes that act on the signed-in account require the
// X-Expected-User-Id header as a precondition only. SQL always uses
// req.user.id. Run after rejectUnauthenticated.
//
// Moved unchanged from server/routes/user.router.js so the email
// verification router can share it.

const errorBody = (code, message) => ({ code, message });

function requireExpectedAccount(req, res, next) {
  const expected = req.get('X-Expected-User-Id');
  if (expected === undefined) {
    return res
      .status(428)
      .json(errorBody('ACCOUNT_REQUIRED', 'Reload your profile before saving.'));
  }
  if (expected !== String(req.user.id)) {
    return res.status(412).json(errorBody('ACCOUNT_CHANGED', 'The signed-in account has changed.'));
  }
  next();
}

module.exports = { requireExpectedAccount };
