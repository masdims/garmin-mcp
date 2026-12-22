"""Run once in an interactive terminal to seed the persistent Garmin token store."""
from getpass import getpass
import os
from pathlib import Path

from garminconnect import Garmin

email = input("Garmin Connect email: ").strip()
password = getpass("Garmin Connect password: ")
tokenstore = Path(os.environ.get("GARMIN_TOKENSTORE", "/data/.garminconnect"))
tokenstore.mkdir(mode=0o700, parents=True, exist_ok=True)
tokenstore.chmod(0o700)

client = Garmin(email, password, prompt_mfa=lambda: getpass("Garmin MFA code: "))
client.login(str(tokenstore))
print("Garmin authentication completed. Tokens are saved in the mounted data volume.")
