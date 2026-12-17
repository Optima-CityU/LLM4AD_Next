"""Plain-text author input policy for the native Claude execution boundary."""

import re

_COMMAND_PREFIX = re.compile(r"^[\s\ufeff]*/")


class NativeCommandNotAllowedError(ValueError):
    """A user prompt would invoke a native command instead of sending prose."""

    def __init__(self):
        """Provide a stable, non-retryable validation message."""
        super().__init__(
            "This chat accepts ordinary text messages; native commands are not supported."
        )

    def public_detail(self) -> dict:
        """Return field-validation information without executing the input."""
        return {
            "code": "NATIVE_COMMAND_NOT_ALLOWED",
            "message": str(self),
            "retryable": False,
        }


def ensure_plain_chat_text(text: str) -> None:
    """Reject command dispatch while preserving accepted text unchanged.

    Args:
        text: The author's complete message, including its original whitespace.

    Raises:
        TypeError: The caller supplied a non-string value.
        NativeCommandNotAllowedError: The message starts with a slash after whitespace.
    """
    if not isinstance(text, str):
        raise TypeError("A text message is required")
    if _COMMAND_PREFIX.match(text):
        raise NativeCommandNotAllowedError()
