from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.security import OAuth2PasswordRequestForm

from app.deps import DB, CurrentUser
from app.errors import Invalid
from app.schemas import PasswordChange, Token, UserOut
from app.security import authenticate, create_access_token, hash_password, verify_password

router = APIRouter(prefix="/auth", tags=["Auth"])


@router.post("/token", response_model=Token, summary="Sign in and get an access token")
def login(form: Annotated[OAuth2PasswordRequestForm, Depends()], db: DB) -> Token:
    user = authenticate(db, form.username, form.password)
    if user is None:
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            "Incorrect username or password",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return Token(access_token=create_access_token(user.id))


@router.get("/me", response_model=UserOut, summary="The signed-in user")
def me(user: CurrentUser):
    return user


@router.post("/change-password", status_code=204, summary="Change your own password")
def change_password(body: PasswordChange, user: CurrentUser, db: DB) -> None:
    if not verify_password(body.current_password, user.hashed_password):
        raise Invalid("Current password is incorrect")
    user.hashed_password = hash_password(body.new_password)
    db.commit()
