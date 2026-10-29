import { createEditingToolRegistry } from "./provider-registry";
import { modalEditingToolProvider } from "./modal-provider";

// 공급자는 서버에서 등록한다. 클라이언트가 임의 코드·URL·인증을 실행하도록 등록할 수 없다.
export const editingToolProviders = createEditingToolRegistry([modalEditingToolProvider]);
