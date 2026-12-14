import { memo } from "react";
import type { Agent, Message } from "../../types";
import { Avatar } from "../../components/Avatar";
import { FileAttachment } from "../../components/FileAttachment";
import { HiveMark } from "../../components/HiveMark";
import { Markdown } from "../../components/Markdown";
import { formatTimestamp } from "../../lib/format";

interface MessageBubbleProps {
  message: Message;
  agent: Agent;
  onShowAgentInfo: () => void;
  onMediaLoad: () => void;
}

export const MessageBubble = memo(function MessageBubble({
  message,
  agent,
  onShowAgentInfo,
  onMediaLoad,
}: MessageBubbleProps): React.JSX.Element {
  const isAgent = message.from.role === "agent";
  const files = message.files?.length ? message.files : message.file ? [message.file] : [];

  return (
    <article className={`message-row${isAgent ? " from-agent" : " from-user"}`}>
      {isAgent ? (
        <button
          type="button"
          className="message-avatar"
          onClick={onShowAgentInfo}
          title={`${agent.name} info`}
          aria-label={`Show ${agent.name} info`}
        >
          <Avatar avatar={agent.avatar} size={30} alt={agent.name} />
        </button>
      ) : null}
      <div className="message-stack">
        <div className="message-meta">
          <span className="message-author">{isAgent ? message.from.name : "user"}</span>
          <time dateTime={message.createdAt}>{formatTimestamp(message.createdAt)}</time>
          {!isAgent ? (
            <span
              className={`message-read${message.read ? " is-read" : ""}`}
              title={message.read ? "Read by the agent" : "Not read by the agent"}
            >
              {message.read ? "Read" : "Unread"}
            </span>
          ) : null}
        </div>
        <div className={`message-bubble${files.length > 0 ? " has-file" : ""}`}>
          {files.length > 0 ? (
            <div className="message-files">
              {files.map((file) => (
                <FileAttachment key={file.id} file={file} onMediaLoad={onMediaLoad} />
              ))}
            </div>
          ) : null}
          {message.text ? <Markdown text={message.text} className="message-text" /> : null}
        </div>
      </div>
      {!isAgent ? (
        <div className="user-avatar" aria-hidden="true">
          <HiveMark size={19} />
        </div>
      ) : null}
    </article>
  );
});
