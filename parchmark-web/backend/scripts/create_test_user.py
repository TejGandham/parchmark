#!/usr/bin/env python
"""
Script to create the default test user (testuser/testpass123), matching app/database/seed.py.
"""

import asyncio
import sys

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

sys.path.append("..")

from app.auth.auth import get_password_hash
from app.database.database import AsyncSessionLocal, async_engine
from app.models.models import User


async def create_test_user(db: AsyncSession) -> bool:
    """Create testuser with testpass123 password."""
    try:
        # Check if testuser already exists
        existing_user = await db.scalar(select(User).where(User.username == "testuser"))
        if existing_user:
            print("User 'testuser' already exists!")
            return True

        # Create testuser
        hashed_password = get_password_hash("testpass123")
        test_user = User(username="testuser", password_hash=hashed_password)

        db.add(test_user)
        await db.commit()
        await db.refresh(test_user)

        print(f"Created user 'testuser' with ID: {test_user.id}")
        print("You can now login with:")
        print("  Username: testuser")
        print("  Password: testpass123")
        return True

    except Exception as e:
        print(f"Error creating test user: {e}")
        await db.rollback()
        return False


async def run() -> bool:
    """Create the test user on a new session, then dispose the engine's connections."""
    try:
        async with AsyncSessionLocal() as db:
            return await create_test_user(db)
    finally:
        await async_engine.dispose()


def main() -> None:
    success = asyncio.run(run())
    sys.exit(0 if success else 1)


if __name__ == "__main__":
    main()
