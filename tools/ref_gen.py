#!/usr/bin/env python3
"""Generate reference TL byte blobs with PyEitaa so the JS implementation can
be cross-checked byte-for-byte. Writes /tmp/eitaa_ref.json."""
import json
import sys

sys.path.insert(0, "/tmp/PyEitaa")
from pyeitaa.tl import functions as F, types as T  # noqa: E402
from pyeitaa.crypto import generate_imei  # noqa: E402

API_ID = 1025907
API_HASH = "452b0359b988148995f22ff0f4229750"

out = {"requests": {}, "responses": {}, "expected": {}}


def hx(b):
    return bytes(b).hex()


app_info = T.EitaaAppInfo(
    build_version=API_ID, device_model="Eitaa Web", system_version="Linux",
    app_version="1.0", lang_code="fa", sign="")

# ---------------- requests (inner method bytes) ----------------
reqs = {}
reqs["sendCode"] = F.auth.SendCodeRequest(
    phone_number="989121234567", api_id=API_ID, api_hash=API_HASH,
    settings=T.CodeSettings())
reqs["signIn"] = F.auth.SignInRequest(
    phone_number="989121234567", phone_code_hash="HASH", phone_code="12345")
reqs["signUp"] = F.auth.SignUpRequest(
    phone_number="989121234567", phone_code_hash="HASH", phone_code="12345",
    first_name="Ali", last_name="Rez", app_info=app_info)
reqs["checkPassword"] = F.auth.CheckPasswordRequest(
    password=T.InputCheckPasswordSRP(srp_id=123, a=b"\x01" * 256, m1=b"\x02" * 32))
reqs["getPassword"] = F.account.GetPasswordRequest()
reqs["refreshToken"] = F.EitaaRefreshTokenRequest(app_info=app_info)
reqs["resolveUsername"] = F.contacts.ResolveUsernameRequest(username="mychannel")
reqs["getHistory"] = F.messages.GetHistoryRequest(
    peer=T.InputPeerChannel(channel_id=123456, access_hash=789),
    offset_id=0, offset_date=0, add_offset=0, limit=100, max_id=0, min_id=0, hash=0)
reqs["getFileDoc"] = F.upload.GetFileRequest(
    location=T.InputDocumentFileLocation(id=11, access_hash=22,
                                        file_reference=b"\xaa\xbb", thumb_size=""),
    offset=0, limit=131072, precise=True)
reqs["getFilePhoto"] = F.upload.GetFileRequest(
    location=T.InputPhotoFileLocation(id=11, access_hash=22,
                                      file_reference=b"\xaa\xbb", thumb_size="y"),
    offset=1048576, limit=1048576, precise=True)
reqs["logOut"] = F.auth.LogOutRequest()
reqs["getUsersSelf"] = F.users.GetUsersRequest(id=[T.InputUserSelf()])
reqs["getChannelMessages"] = F.channels.GetMessagesRequest(
    channel=T.InputChannel(channel_id=123456, access_hash=789),
    id=[T.InputMessageID(id=7), T.InputMessageID(id=8)])
reqs["getMessages"] = F.messages.GetMessagesRequest(id=[T.InputMessageID(id=7)])

for name, obj in reqs.items():
    out["requests"][name] = hx(obj._bytes())

# standalone objects / envelope
out["requests"]["inputPeerChannel"] = hx(T.InputPeerChannel(channel_id=123456, access_hash=789)._bytes())
out["requests"]["inputPeerChat"] = hx(T.InputPeerChat(chat_id=55)._bytes())
out["requests"]["inputPeerUser"] = hx(T.InputPeerUser(user_id=55, access_hash=66)._bytes())
out["requests"]["inputPeerEmpty"] = hx(T.InputPeerEmpty()._bytes())
out["requests"]["inputPhotoFileLocation"] = hx(T.InputPhotoFileLocation(
    id=11, access_hash=22, file_reference=b"\xaa\xbb", thumb_size="y")._bytes())
out["requests"]["inputDocumentFileLocation"] = hx(T.InputDocumentFileLocation(
    id=11, access_hash=22, file_reference=b"\xaa\xbb", thumb_size="")._bytes())
out["requests"]["inputChannel"] = hx(T.InputChannel(channel_id=123456, access_hash=789)._bytes())
out["requests"]["inputMessageID"] = hx(T.InputMessageID(id=7)._bytes())
out["requests"]["inputChannelEmpty"] = hx(T.InputChannelEmpty()._bytes())
out["requests"]["eitaaAppInfo"] = hx(app_info._bytes())
out["requests"]["eitaaObject"] = hx(F.EitaaObjectRequest(
    token="TOK", imei="IMEI", packed_data=bytes.fromhex(out["requests"]["sendCode"]),
    layer=135, flags=128)._bytes())

# ---------------- responses (decode tests) ----------------
resps = {}

user = T.User(id=5, first_name="Ali", last_name="Rez", username="ali", access_hash=123)
channel = T.Channel(id=1, title="Test Channel", date=1700000000,
                    photo=T.ChatPhotoEmpty(), access_hash=999)

photo = T.Photo(id=555, access_hash=666, file_reference=b"\x01\x02",
                date=1700000000, dc_id=2,
                sizes=[T.PhotoSize(type="x", w=50, h=60, size=321),
                       T.PhotoSize(type="y", w=100, h=200, size=12345)])

msg1 = T.Message(id=10, peer_id=T.PeerChannel(channel_id=1), date=1700000000,
                 message="سلام دنیا", grouped_id=77,
                 entities=[T.MessageEntityBold(offset=0, length=4)])
msg2 = T.Message(id=11, peer_id=T.PeerChannel(channel_id=1), date=1700000001,
                 message="کپشن", media=T.MessageMediaPhoto(photo=photo))

resps["sentCode"] = T.auth.SentCode(type=T.auth.SentCodeTypeSms(length=6), phone_code_hash="HASH123")
resps["authorization"] = T.auth.Authorization(token="TOKEN1", user=user)
resps["error"] = T.Error(code=401, text="INVALID_LOGIN")
resps["messages"] = T.messages.Messages(messages=[msg1, msg2], chats=[channel], users=[user])

doc = T.Document(id=999, access_hash=888, file_reference=b"\x03\x04",
                 date=1700000000, mime_type="video/mp4", size=300000, dc_id=2,
                 attributes=[T.DocumentAttributeVideo(duration=10, w=640, h=480)])
msg3 = T.Message(id=20, peer_id=T.PeerChannel(channel_id=1), date=1700000002,
                 message="", media=T.MessageMediaDocument(document=doc))
resps["messagesVideo"] = T.messages.Messages(messages=[msg3], chats=[channel], users=[])
resps["uploadFile"] = T.upload.File(type=T.storage.FileJpeg(), mtime=5, bytes=b"\xde\xad\xbe\xef\x00\x01")
resps["resolvedPeer"] = T.contacts.ResolvedPeer(
    peer=T.PeerChannel(channel_id=1), chats=[channel], users=[])
resps["expireToken"] = T.EitaaUpdatesExpireToken()
resps["updatesToken"] = T.EitaaUpdatesToken(token="NEWTOK", expire=111, date=222)
resps["pong"] = T.Pong(msg_id=111, ping_id=222)
resps["accountPassword"] = T.account.Password(
    has_password=True, hint="hi",
    current_algo=T.PasswordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow(
        salt1=b"aa", salt2=b"bb", g=3, p=b"\x03" * 256),
    srp_b=b"\x05" * 256, srp_id=9,
    new_algo=T.PasswordKdfAlgoUnknown(), new_secure_algo=T.SecurePasswordKdfAlgoUnknown(),
    secure_random=b"\x09" * 8)
resps["authSignUpRequired"] = T.auth.AuthorizationSignUpRequired()

# edit / delete sync + album fixtures
msgTextEdit = T.Message(id=10, peer_id=T.PeerChannel(channel_id=1), date=1700000000,
                        message="\u0645\u062a\u0646 \u0648\u06cc\u0631\u0627\u06cc\u0634\u200c\u0634\u062f\u0647",
                        edit_date=1700000500)
albumAEdit = T.Message(id=30, peer_id=T.PeerChannel(channel_id=1), date=1700000000,
                       message="\u06a9\u067e\u0634\u0646 \u062a\u0627\u0632\u0647", grouped_id=777,
                       edit_date=1700000600, media=T.MessageMediaPhoto(photo=photo))
resps["channelMessagesEdit"] = T.messages.ChannelMessages(
    pts=30, count=2, messages=[msgTextEdit, albumAEdit], chats=[channel], users=[])
resps["channelMessagesDelete"] = T.messages.ChannelMessages(
    pts=31, count=2,
    messages=[T.MessageEmpty(id=10, peer_id=T.PeerChannel(channel_id=1)),
              T.MessageEmpty(id=30, peer_id=T.PeerChannel(channel_id=1))],
    chats=[channel], users=[])

albumA = T.Message(id=30, peer_id=T.PeerChannel(channel_id=1), date=1700000000,
                   message="\u06a9\u067e\u0634\u0646", grouped_id=777,
                   media=T.MessageMediaPhoto(photo=photo))
albumB = T.Message(id=31, peer_id=T.PeerChannel(channel_id=1), date=1700000001,
                   message="", grouped_id=777, media=T.MessageMediaDocument(document=doc))
resps["messagesAlbum"] = T.messages.Messages(messages=[albumA, albumB], chats=[channel], users=[])

for name, obj in resps.items():
    out["responses"][name] = hx(obj._bytes())

# ---------------- expected values for decode assertions ----------------
out["expected"] = {
    "sentCode": {"_": "auth.sentCode", "phone_code_hash": "HASH123",
                 "type_": "auth.sentCodeTypeSms", "type_length": 6},
    "authorization": {"_": "auth.authorization", "token": "TOKEN1",
                      "user_id": "5", "user_first_name": "Ali"},
    "error": {"_": "error", "code": 401, "text": "INVALID_LOGIN"},
    "messages": {
        "_": "messages.messages",
        "n_messages": 2, "n_chats": 1, "n_users": 1,
        "msg1_id": 10, "msg1_text": "سلام دنیا", "msg1_grouped": "77",
        "msg1_entity": "messageEntityBold", "msg1_entity_offset": 0, "msg1_entity_length": 4,
        "msg2_id": 11, "msg2_text": "کپشن",
        "msg2_media": "messageMediaPhoto",
        "photo_id": "555", "photo_access_hash": "666", "photo_ref": "0102",
        "photo_size_y": 12345, "photo_size_x": 321,
        "channel_id": "1", "channel_title": "Test Channel", "channel_access_hash": "999",
    },
    "uploadFile": {"_": "upload.file", "type_": "storage.fileJpeg", "mtime": 5,
                   "bytes": "deadbeef0001"},
    "messagesVideo": {
        "_": "messages.messages",
        "msg_id": 20, "media": "messageMediaDocument",
        "doc_id": "999", "doc_access_hash": "888", "doc_size": 300000,
        "doc_mime": "video/mp4", "doc_ref": "0304",
        "attr": "documentAttributeVideo", "attr_duration": 10,
    },
    "resolvedPeer": {"_": "contacts.resolvedPeer", "peer_": "peerChannel",
                     "peer_channel_id": "1", "chat_title": "Test Channel"},
    "expireToken": {"_": "eitaa_updates_expire_token"},
    "updatesToken": {"_": "eitaa_updates_token", "token": "NEWTOK", "expire": 111, "date": 222},
    "pong": {"_": "pong", "msg_id": "111", "ping_id": "222"},
    "accountPassword": {"_": "account.password", "hint": "hi", "srp_id": "9",
                        "algo_": "passwordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow",
                        "algo_g": 3, "srp_B_len": 256},
    "authSignUpRequired": {"_": "auth.authorizationSignUpRequired"},
    "channelMessagesEdit": {
        "_": "messages.channelMessages", "pts": 30, "n": 2,
        "m1_id": 10, "m1_text": "\u0645\u062a\u0646 \u0648\u06cc\u0631\u0627\u06cc\u0634\u200c\u0634\u062f\u0647",
        "m1_edit_date": 1700000500,
        "m2_id": 30, "m2_text": "\u06a9\u067e\u0634\u0646 \u062a\u0627\u0632\u0647",
        "m2_edit_date": 1700000600, "m2_grouped": "777", "m2_media": "messageMediaPhoto",
    },
    "channelMessagesDelete": {
        "_": "messages.channelMessages", "pts": 31, "n": 2,
        "m1_": "messageEmpty", "m1_id": 10,
        "m2_": "messageEmpty", "m2_id": 30,
    },
    "messagesAlbum": {
        "_": "messages.messages", "n": 2,
        "m1_id": 30, "m1_text": "\u06a9\u067e\u0634\u0646", "m1_grouped": "777",
        "m1_media": "messageMediaPhoto",
        "m2_id": 31, "m2_text": "", "m2_grouped": "777", "m2_media": "messageMediaDocument",
        "m2_doc_id": "999", "m2_doc_size": 300000,
    },
}

out["imei"] = {"phone": "989121234567", "now_ms": 1700000000000,
               "value": generate_imei(1, "989121234567", now_ms=1700000000000)}

# storage.FileJpeg id (for test-built upload.file responses)
out["ids"] = {"storageFileJpeg": T.storage.FileJpeg.CONSTRUCTOR_ID,
              "uploadFile": T.upload.File.CONSTRUCTOR_ID}

json.dump(out, open("/tmp/eitaa_ref.json", "w"))
print("wrote /tmp/eitaa_ref.json (%d request blobs, %d response blobs)"
      % (len(out["requests"]), len(out["responses"])))
