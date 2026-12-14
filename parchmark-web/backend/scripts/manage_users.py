import argparse
import asyncio
import os
import sys

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

# Add the project root to the Python path
sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.auth.auth import get_password_hash
from app.database.database import AsyncSessionLocal, async_engine
from app.models.models import User


async def create_user(db: AsyncSession, username: str, password: str):
    """Creates a new user in the database."""
    user = await db.scalar(select(User).where(User.username == username))
    if user:
        print(f"Error: User '{username}' already exists.")
        return

    hashed_password = get_password_hash(password)
    new_user = User(username=username, password_hash=hashed_password)
    db.add(new_user)
    await db.commit()
    print(f"User '{username}' created successfully.")


async def update_password(db: AsyncSession, username: str, password: str):
    """Updates the password for an existing user."""
    user = await db.scalar(select(User).where(User.username == username))
    if not user:
        print(f"Error: User '{username}' not found.")
        return

    hashed_password = get_password_hash(password)
    user.password_hash = hashed_password
    await db.commit()
    print(f"Password for user '{username}' updated successfully.")


async def delete_user(db: AsyncSession, username: str):
    """Deletes a user from the database."""
    user = await db.scalar(select(User).where(User.username == username))
    if not user:
        print(f"Error: User '{username}' not found.")
        return

    await db.delete(user)
    await db.commit()
    print(f"User '{username}' deleted successfully.")


async def list_users(db: AsyncSession):
    """Lists all users in the database."""
    users = (await db.scalars(select(User).order_by(User.created_at))).all()
    if not users:
        print("No users found.")
        return

    print(f"\nTotal users: {len(users)}\n")
    print(f"{'Username':<20} {'Created At':<25}")
    print("-" * 45)
    for user in users:
        created_at_str = user.created_at.strftime("%Y-%m-%d %H:%M:%S")
        print(f"{user.username:<20} {created_at_str:<25}")


async def run_command(db: AsyncSession, args: argparse.Namespace) -> None:
    """Runs the parsed command against the given session."""
    if args.command == "create":
        await create_user(db, args.username, args.password)
    elif args.command == "update-password":
        await update_password(db, args.username, args.password)
    elif args.command == "delete":
        await delete_user(db, args.username)
    elif args.command == "list":
        await list_users(db)


async def run(args: argparse.Namespace) -> None:
    """Runs the parsed command on a new session, then disposes the engine's connections."""
    try:
        async with AsyncSessionLocal() as db:
            await run_command(db, args)
    finally:
        await async_engine.dispose()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Manage ParchMark users.")
    subparsers = parser.add_subparsers(dest="command", required=True)

    # Create user command
    parser_create = subparsers.add_parser("create", help="Create a new user.")
    parser_create.add_argument("username", help="The username for the new user.")
    parser_create.add_argument("password", help="The password for the new user.")

    # Update password command
    parser_update = subparsers.add_parser("update-password", help="Update a user's password.")
    parser_update.add_argument("username", help="The username of the user to update.")
    parser_update.add_argument("password", help="The new password.")

    # Delete user command
    parser_delete = subparsers.add_parser("delete", help="Delete a user.")
    parser_delete.add_argument("username", help="The username of the user to delete.")

    # List users command
    subparsers.add_parser("list", help="List all users.")

    return parser


def main():
    args = build_parser().parse_args()
    asyncio.run(run(args))


if __name__ == "__main__":
    main()
