# Meta App Review: Instagram texts (paste-ready)

Meta only saves each permission form once the description, screencast and the agreement tick are all filled in. Paste each text below into its permission's form when you upload the video, then tick the agreement yourself.

API test calls: `instagram_basic` and `instagram_manage_comments` both show **Completed**.

---

## instagram_manage_comments

Recover Agent is a customer inbox and CRM for e-commerce businesses. A business connects its own Instagram professional account with Facebook Login for Business. We use instagram_manage_comments for one feature, "Comment to DM", which the business sets up and switches on itself.

How it works: in Settings > Instagram the business creates a rule. It picks one or more of its own posts or reels, enters keywords (for example "price" or "link"), and writes the private message to send. While the rule is on, our server reads new comments on those posts about once a minute (GET /{media-id}/comments). When a comment matches a keyword, we send one private reply to that commenter through the Instagram messaging API using the comment ID, so the customer receives the requested details in their DMs. If the business has written public replies, we also post one short public reply under the comment (POST /{comment-id}/replies), for example "Sent you a DM!", only after the private reply succeeds and within a per-post limit the business sets.

We never hide or delete comments, never reply to the business's own comments, and send at most one private reply per comment. Rules can skip comments that mention other accounts and exclude chosen words. Sending pauses automatically if Meta returns a rate-limit or policy error.

What we store: the comment ID, the commenter's username, the comment text and the reply status, so the business can see each reply in "Recent activity" and avoid duplicates. This data stays in that business's workspace and is shown only to its members. It is not used for advertising, sold or shared.

Why it is needed: businesses get many comments asking for prices or links. Without this permission they must answer each one by hand, and customers often wait hours. With it, the customer gets a reply in their DMs within about a minute and the business's team can continue the conversation in the Recover Agent inbox.

---

## instagram_manage_messages

Recover Agent is a customer inbox and CRM for e-commerce businesses. A business connects its own Instagram professional account with Facebook Login for Business, and its team then handles Instagram DMs in the same inbox they use for their other customer chats.

Receiving: messages that customers send to the business's Instagram account are received by webhook and by reading the account's conversations (GET /{ig-id}/conversations and the messages in them) about once a minute. Each conversation appears in the Recover Agent inbox with the customer's Instagram username, so the team knows who they are talking to.

Replying: a team member reads the message and types a reply in the inbox. We send it with POST /{ig-id}/messages. Replies are sent only inside Instagram's 24-hour messaging window, which starts when the customer messages the business. We do not send bulk or promotional messages to people who have not contacted the business.

Comment to DM: when the business turns on a comment rule (see instagram_manage_comments), we send one private reply to a customer who commented a chosen keyword on the business's own post. This can be a text message or product cards from the business's Shopify store with links to the product pages. If the business adds a button, the product cards are sent only after the customer taps it, and an optional single reminder can follow within the 24-hour window. The reminder is skipped if the customer or the team has already written.

What we store: message text, message and conversation IDs, timestamps and the customer's username. This data stays in the business's own workspace and is shown only to its members. It is not used for advertising, sold or shared. If the business disconnects Instagram, we delete the access token and stop reading and sending; the business keeps its earlier conversation history.

Why it is needed: without this permission the business cannot see or answer its Instagram customers inside Recover Agent, and its team would have to switch between apps and lose the shared customer history.

---

## instagram_basic

Recover Agent uses instagram_basic to identify and display the Instagram professional account a business connects, and to let the business choose its own posts.

1. Connecting: after the business signs in with Facebook Login for Business, we read the account's ID and username (GET /me and /{ig-id}?fields=id,username). We show "@username - Connected" in Settings > Instagram so the business knows which account is linked, and we use the ID to receive and send that account's messages.
2. Choosing posts: when the business creates a Comment to DM rule, we list its recent posts and reels (GET /{ig-id}/media with caption, media type, timestamp, thumbnail and permalink). The business sees thumbnails and picks which posts the rule should watch.

We only read the connected business account's own profile and media. We do not read other users' profiles or media through this permission. The data is stored in the business's workspace, shown only to its members, and not used for advertising, sold or shared. Disconnecting removes the access token.

Why it is needed: without it we cannot tell the business which account is connected or let it pick the posts for its comment rules.

---

## Reviewer instructions

Website: https://wa.recoveragent.ai

Test login (business user):
- Email: <ADD TEST LOGIN EMAIL>
- Password: <ADD TEST LOGIN PASSWORD>

This workspace already has an Instagram professional account connected. To test with your own Instagram test account, you can reconnect it in step 2.

1. Log in at https://wa.recoveragent.ai with the test login above.
2. Go to Settings > Instagram. The connected account is shown as "@username - Connected". To connect your own account, open the menu (three dots) and choose Reconnect, then complete Facebook Login for Business and grant the Instagram permissions. (instagram_basic)
3. From a different Instagram account, send a DM to the connected account. Open Inbox > Instagram in Recover Agent. The message appears within about one minute with the sender's username. (instagram_manage_messages)
4. Type a reply in the inbox and press Send. The reply arrives in that Instagram account's DMs. (instagram_manage_messages)
5. Back in Settings > Instagram, click New rule. Pick a post, add a keyword such as demo123, choose "Text message", write the DM text, optionally add a public reply, then save. Turn the rule on with its switch. (instagram_basic for the post list, instagram_manage_comments)
6. From the other Instagram account, comment demo123 on that post. Within about one minute that account receives the private reply as a DM, and the public reply (if added) appears under the comment. "Recent activity" in Settings > Instagram shows "DM sent" and "Public reply sent". (instagram_manage_comments, instagram_manage_messages)
7. Turn the rule off when finished.

Note: Recover Agent reads new messages and comments about once a minute, so please allow up to a minute for each step.
